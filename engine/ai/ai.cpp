// SLIVER aim AI (C++ -> ai.wasm).
//
// Decides where a Harvester aims. It watches the player's velocity (a smoothed average = reaction lag, plus a short
// history used to "rewind" to where the player was a moment ago), leads moving targets, adds human-like error, and for
// ground blasts (circles and rings) runs a fairness search: the blast is nudged until the player could still walk out
// of it in the time they have. Difficulty d in [0, 1] sharpens every part of it.
//
// No libc, no allocation, no imports. All math is float32 on purpose: the browser build and the tests must agree bit
// for bit with the shipped game, so keep the order of operations when you edit a formula. sin/cos are our own
// polynomial so results never depend on a math library. See docs/ABI.md for the struct layouts.
//
// Build: clang++ --target=wasm32 -O2 -nostdlib -fno-exceptions -fno-rtti (see build/build.sh)

typedef unsigned int u32;
typedef int i32;

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

static const float PI = 3.14159265358979f;
static const float HALF_PI = 1.57079632679490f;
static const float INV_TWO_PI = 0.159154943091895f;
static const float DEG = 0.0174532925199433f; // radians per degree

// ------------------------------------------------------------------------------------------------------------ structs
struct AimReq {             // 30 words, written by JS before ai_aim()
    float sx, sy;           // 0  caster (or spawn) point
    float px, py;           // 8  player now
    float speed;            // 16 missile speed (0 for AoE)
    float accel;            // 20
    float speed_max;        // 24
    float cast;             // 28 seconds from aim lock to spawn
    float delay;            // 32 extra seconds from spawn until an AoE resolves
    float range;            // 36 a circle target is clamped to it
    float difficulty;       // 40 0..1
    u32 kind;               // 44 0 line, 1 beam, 2 circle, 3 returner, 4 ring, 5 charged, 6 trap line
    u32 force_mode;         // 48 0 auto, 1 current, 2 full lead, 3 half lead
    u32 no_error;           // 52
    float ring_r;           // 56 ring radius (kind 4) or circle radius (kind 2); 0 turns the fairness search off
    u32 fan_count;          // 60 shots in a fan (>= 2 clamps the error to the fan)
    float fan_spread_deg;   // 64 whole fan angle
    float charge_time;      // 68 max charge time of a charged shot whose range grows (0 = none)
    float charge_min_range; // 72 range at zero charge
    float origin_reach;     // 76 the shot may start up to this far from the caster, toward the player (0 = none)
    float switch_dist;      // 80 a charged missile changes speed after this distance (0 = never)
    float switch_speed;     // 84 ...to this speed
    float min_dist;         // 88 casters closer than this are flagged too_close
    float champ_r;          // 92 player radius (0 = 52)
    float move_speed;       // 96 player move speed (0 = 335)
    float react;            // 100 player reaction time used by the fairness rule (0 = by difficulty)
    float halfw;            // 104 missile half width, added to the escape need
    float band;             // 108 ring band half width (0 = 10.5% of the radius)
    float arena_w;          // 112 (0 = 2400)
    float arena_h;          // 116 (0 = 1350)
};

struct AimRes {             // 22 words, read by JS after ai_aim()
    float dirx, diry;       // 0  final unit direction
    float tx, ty;           // 8  final aim point (circle / ring centre)
    float lx, ly;           // 16 ideal full-lead point
    float t_impact;         // 24 seconds from lock to impact
    float err;              // 28 radians (lines) or units (circles; ring: radius used)
    u32 mode;               // 32 0 current, 1 lead, 2 half lead
    float evx, evy;         // 36 smoothed player velocity used
    float charge;           // 44 charge time chosen
    float range_used;       // 48 range after charging
    float ox, oy;           // 52 shot origin after origin_reach
    float t_window;         // 60 time the player has to react: t_impact - react
    float escape_need;      // 64 units the player must walk to be safe (fairness), or champ_r + halfw for lines
    float escape_have;      // 68 units the player can walk in t_window
    u32 too_close;          // 72 caster nearer than min_dist
    float dist;             // 76 caster to player
    float react;            // 80 reaction time used
    float push;             // 84 how far the fairness search moved the blast
};

// The zone a blast covers and the box the player can stand in.
struct Geo {
    float cx, cy;           // centre
    float r_out;            // safe outside this radius (player radius and a 4 u margin included)
    float r_in;             // ring hole: also safe inside this radius (<= 0 = no hole)
    float minx, miny, maxx, maxy; // where the player's centre can be
};

static u32 rng = 0x9E3779B9u;
static AimReq req;
static AimRes res;
// smoothed velocity (EMA: the AI's reaction lag) and the last raw velocity
static float ema_vy, ema_vx, last_vy, last_vx;
// short history of the player's movement, newest at head-1: displacement and dt of each observed step
static i32 hist_n, hist_head;
static const i32 HIST = 128;
static float hist_dx[HIST], hist_dy[HIST], hist_dt[HIST];

// ------------------------------------------------------------------------------------------------------------- helpers
static inline float clamp01(float x) { return x < 0.0f ? 0.0f : (x > 1.0f ? 1.0f : x); }
static inline float clampf(float x, float lo, float hi) { return x < lo ? lo : (x > hi ? hi : x); }
static inline float lerp(float a, float b, float t) { return a + (b - a) * t; }
static inline float sqrt_pos(float x) { return x > 0.0f ? __builtin_sqrtf(x) : 0.0f; }
static inline float minf(float a, float b) { return a < b ? a : b; }

// sin on any angle: reduce to [-pi/2, pi/2], then a degree-11 Taylor polynomial.
static float fsin(float x) {
    float q = x * INV_TWO_PI;
    i32 k = (i32)(q + (q >= 0.0f ? 0.5f : -0.5f));
    float r = x - (float)k * 2.0f * PI;
    if (r > HALF_PI) r = PI - r;
    else if (r < -HALF_PI) r = -PI - r;
    float r2 = r * r;
    return r * (r2 * (r2 * (r2 * (r2 * (r2 * -2.50521083854e-8f + 2.75573192240e-6f) - 1.98412698413e-4f)
                            + 8.33333333333e-3f) - 1.66666666667e-1f) + 1.0f);
}
static inline float fcos(float x) { return fsin(x + HALF_PI); }

static u32 next_u32() {
    u32 x = rng;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    rng = x;
    return x;
}
static inline float uniform01() { return (float)(next_u32() >> 8) * (1.0f / 16777216.0f); }

// Roughly Gaussian (sum of 12 uniforms), mean 0, sigma 1.
static float gauss() {
    float s = 0.0f;
    for (int i = 0; i < 12; i++) s += uniform01();
    return s - 6.0f;
}
static inline float gauss3() { return clampf(gauss(), -3.0f, 3.0f); } // clamped to +-3 sigma

// Seconds a missile needs to fly `dist` (acceleration up to speed_max, optional speed switch after switch_dist).
static float travel_time(float dist) {
    const float v = req.speed, a = req.accel, vmax = req.speed_max;
    const float sd = req.switch_dist;
    if (sd < dist && sd > 0.0f && req.switch_speed > 0.0f) {
        float t = 0.0f;
        if (v > 0.0f) {
            if (a <= 0.0f || vmax <= v) {
                t = sd / v;
            } else {
                float ta = (vmax - v) / a;
                float da = v * ta + ta * (ta * (a * 0.5f));
                if (da >= sd) t = (sqrt_pos(v * v + sd * (a + a)) - v) / a;
                else t = ta + (sd - da) / vmax;
            }
        }
        return (dist - sd) / req.switch_speed + t;
    }
    if (v <= 0.0f) return 0.0f;
    if (a <= 0.0f || vmax <= v) return dist / v;
    float ta = (vmax - v) / a;
    float da = v * ta + ta * (ta * (a * 0.5f));
    if (da >= dist) return (sqrt_pos(v * v + (a + a) * dist) - v) / a;
    return ta + (dist - da) / vmax;
}

// Flight time T so a shot from (ox, oy) meets a target moving at (vx, vy) that will be at P + V*t0 when the shot
// leaves. Constant speed: solve (V.V - s^2)T^2 + 2(D.V)T + D.D = 0. Otherwise fixed-point iteration on travel_time.
static float lead_time(float ox, float oy, float vx, float vy, float t0) {
    const float dy = (vy * t0 + req.py) - oy;
    const float dx = (vx * t0 + req.px) - ox;
    const float s = req.speed;
    const bool constant = req.accel <= 0.0f || req.speed_max <= s;
    const bool switches = req.switch_dist > 0.0f && req.switch_speed > 0.0f;
    if (constant && !switches) {
        const float vv = vx * vx + vy * vy, ss = s * s;
        if (vv < ss * 0.999f) { // the shot is faster than the target, so there is exactly one positive root
            const float a = vv - ss;
            float b = dx * vx + dy * vy;
            b = b + b;
            const float t = (-b - sqrt_pos(b * b + (a * -4.0f) * (dx * dx + dy * dy))) / (a + a);
            return t < 0.0f ? 0.0f : t;
        }
    }
    float t = travel_time(sqrt_pos(dx * dx + dy * dy));
    for (int i = 0; i < 12; i++) {
        const float ex = vx * t + dx, ey = vy * t + dy;
        t = travel_time(sqrt_pos(ex * ex + ey * ey));
    }
    return t;
}

// ----------------------------------------------------------------------------------------------- fairness (escapes)

// The worst escape distance over the player's next `react` seconds of drift: 9 samples along (vx, vy).
static float escape_need(const Geo& g, float px, float py, float vx, float vy, float react) {
    const float cx = g.cx, cy = g.cy, rin = g.r_in;
    const float minx = g.minx, miny = g.miny, maxx = g.maxx, maxy = g.maxy;
    const float rin2 = rin * rin;

    // Where the hole meets each wall of the box: a chord [lo, hi] along that wall, or none.
    const float d_bottom2 = (maxy - cy) * (maxy - cy);
    float h = sqrt_pos(rin2 - d_bottom2);
    const float b_lo = (cx - h) > minx ? (cx - h) : minx, b_hi = (cx + h) < maxx ? (cx + h) : maxx;
    const bool no_bottom = !(d_bottom2 <= rin2) | !(b_lo <= b_hi);

    h = sqrt_pos(rin2 - (maxx - cx) * (maxx - cx));
    const float r_lo = (cy - h) > miny ? (cy - h) : miny, r_hi = (cy + h) < maxy ? (cy + h) : maxy;
    const bool no_right = !((maxx - cx) * (maxx - cx) <= rin2) | !(r_lo <= r_hi);

    const float d_top2 = (miny - cy) * (miny - cy);
    h = sqrt_pos(rin2 - d_top2);
    const float t_lo = (cx - h) > minx ? (cx - h) : minx, t_hi = (cx + h) < maxx ? (cx + h) : maxx;
    const bool no_top = !(d_top2 <= rin2) | !(t_lo <= t_hi);

    h = sqrt_pos(rin2 - (minx - cx) * (minx - cx));
    const float l_lo = (cy - h) > miny ? (cy - h) : miny, l_hi = (cy + h) < maxy ? (cy + h) : maxy;
    const bool no_left = !((minx - cx) * (minx - cx) <= rin2) | !(l_lo <= l_hi);

    const float in_maxy = maxy + 0.001f, in_miny = miny - 0.001f, in_maxx = maxx + 0.001f, in_minx = minx - 0.001f;
    const float rout = g.r_out, rout2 = rout * rout;

    float worst = 0.0f;
    for (int i = 0; i < 9; i++) {
        const float t = ((float)i * react) * 0.125f;
        const float x = clampf(vx * t + px, minx, maxx);
        const float y = clampf(vy * t + py, miny, maxy);
        const float ox = x - cx, oy = y - cy;
        const float dist = sqrt_pos(ox * ox + oy * oy);

        float need = 0.0f;
        if (!(dist >= rout)) {
            bool done = false;
            if (dist <= 0.001f) {
                // dead centre: any direction works if its exit point is inside the box
                for (int k = 0; k < 8; k++) {
                    const float a = (float)k * 0.785398163397f;
                    const float ex = fcos(a) * rout + cx;
                    const float ey = fsin(a) * rout + cy;
                    if (in_minx <= ex && in_maxx >= ex && in_miny <= ey && in_maxy >= ey) {
                        need = rout;
                        done = true;
                        break;
                    }
                }
            } else {
                // straight out along the radius, if that exit point is inside the box
                const float ex = (ox / dist) * rout + cx;
                if (in_minx <= ex && in_maxx >= ex) {
                    const float ey = (oy / dist) * rout + cy;
                    if (in_miny <= ey && in_maxy >= ey) {
                        need = rout - dist;
                        done = true;
                    }
                }
            }
            if (!done) {
                // pinned against a wall: the nearest safe point is where the circle meets a wall, or a corner
                const float xs[2] = {minx, maxx}, ys[2] = {miny, maxy};
                const float cxp = minx > x ? minx : (maxx < x ? maxx : x);
                const float cyp = miny > y ? miny : (maxy < y ? maxy : y);
                const float dxp = cxp - x, dxc = cxp - cx;
                const float dyp2 = (cyp - y) * (cyp - y), dyc2 = (cyp - cy) * (cyp - cy);
                const float to_maxy2 = (maxy - y) * (maxy - y), to_miny2 = (miny - y) * (miny - y);
                float best = 1e9f;
                for (int j = 0; j < 2; j++) {
                    const float wx = xs[j];               // vertical wall x = wx
                    const float wdx2 = (wx - cx) * (wx - cx);
                    if (wdx2 <= rout2) {
                        const float dxw = wx - x;
                        const float hh = sqrt_pos(rout2 - wdx2);
                        const float y1 = cy - hh;
                        if (y1 >= miny && y1 <= maxy) best = minf(sqrt_pos(dxw * dxw + (y1 - y) * (y1 - y)), best);
                        const float y2 = cy + hh;
                        if (y2 >= miny && y2 <= maxy) best = minf(sqrt_pos(dxw * dxw + (y2 - y) * (y2 - y)), best);
                    }
                    if (sqrt_pos(wdx2 + dyc2) >= rout) best = minf(sqrt_pos((wx - x) * (wx - x) + dyp2), best);

                    const float wy = ys[j];               // horizontal wall y = wy
                    const float wdy2 = (wy - cy) * (wy - cy);
                    if (wdy2 <= rout2) {
                        const float dyw2 = (wy - y) * (wy - y);
                        const float hh = sqrt_pos(rout2 - wdy2);
                        const float x1 = cx - hh;
                        if (x1 >= minx && x1 <= maxx) best = minf(sqrt_pos((x1 - x) * (x1 - x) + dyw2), best);
                        const float x2 = cx + hh;
                        if (x2 >= minx && x2 <= maxx) best = minf(sqrt_pos((x2 - x) * (x2 - x) + dyw2), best);
                    }
                    if (sqrt_pos(dxc * dxc + wdy2) >= rout) best = minf(sqrt_pos(dxp * dxp + (wy - y) * (wy - y)), best);

                    const float dxw = wx - x;             // the two corners on this vertical wall
                    if (sqrt_pos(wdx2 + d_top2) >= rout) best = minf(sqrt_pos(dxw * dxw + to_miny2), best);
                    if (sqrt_pos(wdx2 + d_bottom2) >= rout) best = minf(sqrt_pos(dxw * dxw + to_maxy2), best);
                }
                need = best;
            }
        }

        if (rin > 0.0f) {
            // a ring is also escaped by stepping into its hole
            float alt;
            if (dist <= rin) {
                alt = 0.0f;
            } else {
                const float hx = (ox / dist) * rin + cx;
                const float hy = (oy / dist) * rin + cy;
                if (in_minx <= hx && in_maxx >= hx && in_miny <= hy && in_maxy >= hy) {
                    alt = dist - rin;
                } else {
                    // the straight path leaves the box: use where the hole meets a wall
                    alt = 1e9f;
                    if (!no_left) {
                        const float yy = l_lo > y ? l_lo : (l_hi < y ? l_hi : y);
                        alt = minf(sqrt_pos((minx - x) * (minx - x) + (yy - y) * (yy - y)), 1e9f);
                    }
                    if (!no_top) {
                        const float xx = t_lo > x ? t_lo : (t_hi < x ? t_hi : x);
                        alt = minf(sqrt_pos((xx - x) * (xx - x) + (miny - y) * (miny - y)), alt);
                    }
                    if (!no_right) {
                        const float yy = r_lo > y ? r_lo : (r_hi < y ? r_hi : y);
                        alt = minf(sqrt_pos((maxx - x) * (maxx - x) + (yy - y) * (yy - y)), alt);
                    }
                    if (!no_bottom) {
                        const float xx = b_lo > x ? b_lo : (b_hi < x ? b_hi : x);
                        alt = minf(sqrt_pos((xx - x) * (xx - x) + (maxy - y) * (maxy - y)), alt);
                    }
                }
            }
            need = minf(alt, need);
        }
        worst = need > worst ? need : worst;
    }
    return worst;
}

// Moves the blast (g.cx, g.cy) the least it takes so the player can escape it within `budget` units, keeping it
// within `max_r` of the caster. Returns the escape need at the final spot.
static float make_fair(Geo& g, float px, float py, float vx, float vy, float react, float budget, float sx, float sy,
                       float max_r) {
    float need = escape_need(g, px, py, vx, vy, react);
    if (need <= budget) return need;

    // search outward from the player's likely spot, starting straight away from them, then all around
    const float cx = g.cx, cy = g.cy;
    float dx = cx - ((vx * react) * 0.5f + px), dy = cy - ((vy * react) * 0.5f + py);
    float m = sqrt_pos(dx * dx + dy * dy);
    if (m < 0.001f) {
        dx = cx - sx;
        dy = cy - sy;
        m = sqrt_pos(dx * dx + dy * dy);
    }
    const bool still = m < 0.001f;
    const float den = still ? 1.0f : m;
    const float ux = (still ? 1.0f : dx) / den, uy = (still ? 0.0f : dy) / den;

    float dir_y[17], dir_x[17];
    dir_x[0] = ux;
    dir_y[0] = uy;
    for (int i = 0; i < 16; i++) {
        const float a = (float)i * 0.392699081699f; // 22.5 degree steps
        const float c = fcos(a), s = fsin(a);
        dir_y[i + 1] = ux * s + uy * c;
        dir_x[i + 1] = ux * c + s * -uy;
    }

    const float vmag = sqrt_pos(vx * vx + vy * vy);
    const float limit = (g.r_out + g.r_out) + (vmag + vmag) * react + 400.0f;
    if (limit >= 6.0f) {
        const float max_r2 = (max_r + 0.01f) * (max_r + 0.01f);
        for (float r = 6.0f; r <= limit; r += 6.0f) {
            for (int j = 0; j < 17; j++) {
                const float ny = dir_y[j] * r + cy, nx = dir_x[j] * r + cx;
                if (max_r > 0.0f && (nx - sx) * (nx - sx) + (ny - sy) * (ny - sy) > max_r2) continue;
                g.cy = ny;
                g.cx = nx;
                float best = escape_need(g, px, py, vx, vy, react);
                if (best > budget) continue;
                // fair at r: bisect back toward r - 6 for the smallest push that is still fair
                float lo = r - 6.0f, hi = r;
                for (int b = 0; b < 8; b++) {
                    const float mid = (lo + hi) * 0.5f;
                    const float my = dir_y[j] * mid + cy, mx = dir_x[j] * mid + cx;
                    g.cy = my;
                    g.cx = mx;
                    float n = 1e9f;
                    if (!(max_r > 0.0f) || !((mx - sx) * (mx - sx) + (my - sy) * (my - sy) > max_r2))
                        n = escape_need(g, px, py, vx, vy, react);
                    const bool ok = n <= budget;
                    best = ok ? n : best;
                    hi = ok ? mid : hi;
                    lo = ok ? lo : mid;
                }
                g.cy = dir_y[j] * hi + cy;
                g.cx = dir_x[j] * hi + cx;
                return best;
            }
        }
    }
    // nothing fair nearby: put it as far from the player as the range allows, behind the caster
    const float fx = sx - px, fy = sy - py;
    const float fm = sqrt_pos(fx * fx + fy * fy);
    const bool same = fm < 0.001f;
    const float fden = same ? 1.0f : fm;
    const float reach = max_r > 0.0f ? max_r : 0.0f;
    g.cy = ((same ? 0.0f : fy) / fden) * reach + sy;
    g.cx = ((same ? 1.0f : fx) / fden) * reach + sx;
    return escape_need(g, px, py, vx, vy, react);
}

// --------------------------------------------------------------------------------------------------------------- ABI
EXPORT(ai_req) u32 ai_req() { return (u32)(unsigned long)&req; }
EXPORT(ai_res) u32 ai_res() { return (u32)(unsigned long)&res; }
EXPORT(ai_req_min_dist_off) u32 ai_req_min_dist_off() { return __builtin_offsetof(AimReq, min_dist); }
EXPORT(ai_res_t_window_off) u32 ai_res_t_window_off() { return __builtin_offsetof(AimRes, t_window); }
EXPORT(ai_res_escape_need_off) u32 ai_res_escape_need_off() { return __builtin_offsetof(AimRes, escape_need); }

EXPORT(ai_seed) void ai_seed(u32 seed) {
    rng = seed ? seed : 0x9E3779B9u;
    ema_vy = ema_vx = last_vy = last_vx = 0.0f;
    hist_n = hist_head = 0;
}

EXPORT(ai_rng_state) u32 ai_rng_state() { return rng; }

// Call after every sim step with the player's velocity. tau = lerp(0.25, 0.05, d) s of reaction lag.
EXPORT(ai_observe) void ai_observe(float vx, float vy, float dt, float d) {
    last_vx = vx;
    last_vy = vy;
    const float a = dt / (lerp(0.25f, 0.05f, clamp01(d)) + dt);
    ema_vx = (vx - ema_vx) * a + ema_vx;
    ema_vy = (vy - ema_vy) * a + ema_vy;
    if (dt > 0.0f) {
        hist_dx[hist_head] = vx * dt;
        hist_dy[hist_head] = vy * dt;
        hist_dt[hist_head] = dt;
        hist_head = (hist_head + 1) % HIST;
        if (hist_n <= HIST - 1) hist_n++;
    }
}

// Sets the average directly (after a reset or a teleport) and forgets the history.
EXPORT(ai_set_velocity) void ai_set_velocity(float vx, float vy) {
    ema_vy = vy;
    ema_vx = vx;
    last_vx = vx;
    last_vy = vy;
    hist_n = 0;
    hist_head = 0;
}

static inline bool flies(u32 kind) { return kind < 7 && ((105u >> kind) & 1); } // kinds 0, 3, 5, 6

// A NaN or infinite input used to send the search loops spinning forever (the shipped 0.8 build did this too).
// Such a field now reads as 0, which every field treats as "use the default". Finite inputs are untouched,
// so results for real requests stay bit-identical to the shipped build.
static void sanitize_req() {
    u32* w = reinterpret_cast<u32*>(&req);
    constexpr u32 int_fields = (1u << 11) | (1u << 12) | (1u << 13) | (1u << 15); // kind, force_mode, no_error, fan_count
    for (u32 i = 0; i < sizeof(AimReq) / 4; i++)
        if (!((int_fields >> i) & 1) && (w[i] & 0x7f800000u) == 0x7f800000u) w[i] = 0;
}

EXPORT(ai_aim) void ai_aim() {
    sanitize_req();
    Geo g;
    const float d_raw = req.difficulty;
    const u32 kind = req.kind;
    const float sx = req.sx, sy = req.sy;

    // shot origin: optionally starts closer to the player (up to origin_reach, never past half the range)
    float range = req.range, ox = sx, oy = sy;
    if (req.origin_reach > 0.0f) {
        const float dx = req.px - sx, dy = req.py - sy;
        const float dist = sqrt_pos(dx * dx + dy * dy);
        if (dist > 0.0001f) {
            float shift = range * -0.5f + dist;
            shift = shift < 0.0f ? 0.0f : shift;
            shift = shift > req.origin_reach ? req.origin_reach : shift;
            oy = (dy / dist) * shift + sy;
            ox = (dx / dist) * shift + sx;
        }
    }
    const float d = d_raw < 0.0f ? 0.0f : (d_raw > 1.0f ? 1.0f : d_raw);
    const float t0 = req.cast + req.delay;
    const float evy = ema_vy, evx = ema_vx;
    res.oy = oy;
    res.ox = ox;
    res.range_used = range;

    // how long the shot takes to arrive (missiles lead; charged shots charge just enough to reach)
    float charge = 0.0f, flight = 0.0f;
    if (flies(kind) && req.speed > 0.0f) {
        flight = lead_time(ox, oy, evx, evy, t0);
        const float cmax = req.charge_time, rmin = req.charge_min_range;
        if (cmax > 0.0f && range > rmin) {
            const float span = range - rmin;
            for (int i = 0; i < 6; i++) {
                const float tt = (t0 + charge) + flight;
                const float ddx = (evx * tt + req.px) - ox, ddy = (evy * tt + req.py) - oy;
                const float want = sqrt_pos(ddx * ddx + ddy * ddy) + 50.0f;
                charge = cmax * clamp01((want - rmin) / span);
                flight = lead_time(ox, oy, evx, evy, t0 + charge);
            }
            res.range_used = span * (charge / cmax) + rmin;
        }
    }
    res.charge = charge;
    res.evy = evy;
    res.evx = evx;
    const float t_imp = (t0 + charge) + flight;
    res.t_impact = t_imp;
    const float px = req.px, py = req.py;
    const float lx = evx * t_imp + px, ly = evy * t_imp + py;
    res.lx = lx;
    res.ly = ly;

    // aim mode: at the player, full lead or half lead. Smarter casters lead more.
    u32 mode;
    float lead;
    if (req.force_mode - 1 < 3) {
        mode = req.force_mode - 1;
        lead = mode == 0 ? 0.0f : (mode == 1 ? 1.0f : 0.5f);
    } else {
        const float u = uniform01();
        const float p_now = (1.0f - d) * 0.6f;
        if (u < p_now) { mode = 0; lead = 0.0f; }
        else if (u < lerp(0.3f, 0.8f, d) + p_now) { mode = 1; lead = 1.0f; }
        else { mode = 2; lead = 0.5f; }
    }
    res.mode = mode;

    // fairness numbers: how long the player has, how far they can walk in it, how far they need to
    const float react = req.react > 0.0f ? req.react : lerp(0.4f, 0.25f, d);
    res.react = react;
    const float window = t_imp - react;
    res.t_window = window;
    const float cr = req.champ_r > 0.0f ? req.champ_r : 52.0f;
    res.escape_need = cr + (req.halfw > 0.0f ? req.halfw : 0.0f);
    const float dist = sqrt_pos((px - sx) * (px - sx) + (py - sy) * (py - sy));
    res.dist = dist;
    const float have = (req.move_speed > 0.0f ? req.move_speed : 335.0f) * window;
    res.escape_have = have;
    res.too_close = (req.min_dist > 0.0f) & (dist < req.min_dist);
    res.push = 0.0f;

    float ay = (ly - py) * lead + py;
    float ax = (lx - px) * lead + px;
    float budget = 0.0f;
    if (kind == 2 || kind == 4) {
        // ground blasts aim at where the player was a moment ago (rewind), so a perfect read is never a death trap
        const float rewind = lerp(0.25f, 0.15f, d);
        float hx = px, hy = py, back = 0.0f;
        bool short_history = rewind > 0.0f;
        if (rewind > 0.0f && hist_n >= 1) {
            i32 idx = hist_head;
            for (i32 k = 1;; k++) {
                float frac = 1.0f;
                idx = (idx + HIST - 1) % HIST;
                const float dt = hist_dt[idx];
                if (back + dt > rewind) frac = (rewind - back) / dt;
                back = dt * frac + back;
                short_history = back < rewind;
                hy = hy - hist_dy[idx] * frac;
                hx = hx - hist_dx[idx] * frac;
                if (k >= hist_n || !(back < rewind)) break;
            }
        }
        if (short_history) { // not enough history: extrapolate the rest with the last velocity
            const float rest = rewind - back;
            hy = hy - last_vy * rest;
            hx = hx - last_vx * rest;
        }
        g.miny = cr;
        g.minx = cr;
        const float maxy = (req.arena_h > 0.0f ? req.arena_h : 1350.0f) - cr;
        g.maxy = maxy;
        const float t_lead = rewind + t_imp;
        float my = evy * t_lead, mx = evx * t_lead;
        const float maxx = (req.arena_w > 0.0f ? req.arena_w : 2400.0f) - cr;
        g.maxx = maxx;
        if (maxx < cr) g.maxx = cr;
        my = my * lead;
        mx = mx * lead;
        if (maxy < cr) g.maxy = cr;
        ay = my + hy;
        ax = mx + hx;
        budget = have - lerp(50.0f, 12.0f, d); // a safety margin that shrinks with difficulty
        budget = budget < 0.0f ? 0.0f : budget;
    }

    if (kind == 2) {
        // circle: Gaussian position error, clamped to range, then the fairness search
        float ex = 0.0f, ey = 0.0f;
        if (!req.no_error) {
            const float sigma = lerp(90.0f, 10.0f, d);
            ex = sigma * gauss3();
            ey = sigma * gauss3();
        }
        ax = ax + ex;
        ay = ay + ey;
        float tdx = ax - sx, tdy = ay - sy;
        float tdist = sqrt_pos(tdx * tdx + tdy * tdy);
        if (req.range > 0.0f && tdist > req.range) {
            ay = (tdy / tdist) * req.range + sy;
            ax = (tdx / tdist) * req.range + sx;
            tdist = req.range;
        }
        if (req.ring_r > 0.0f) {
            g.r_in = 0.0f;
            g.r_out = (cr + req.ring_r) + 4.0f;
            g.cx = ax;
            g.cy = ay;
            res.escape_need = make_fair(g, req.px, req.py, last_vx, last_vy, react, budget, sx, sy, req.range);
            const float fx = g.cx, fy = g.cy;
            res.push = sqrt_pos((fx - ax) * (fx - ax) + (fy - ay) * (fy - ay));
            const float dd = (fx - sx) * (fx - sx) + (fy - sy) * (fy - sy);
            tdist = dd > 0.0f ? __builtin_sqrtf(dd) : 0.0f;
            ax = fx;
            ay = fy;
        } else {
            res.escape_need = 0.0f;
        }
        res.ty = ay;
        res.tx = ax;
        res.err = sqrt_pos(ex * ex + ey * ey);
        float diry = 0.0f, dirx = 1.0f;
        if (tdist > 0.0001f) {
            diry = (ay - sy) / tdist;
            dirx = (ax - sx) / tdist;
        }
        res.diry = diry;
        res.dirx = dirx;
    } else if (kind == 4) {
        // ring: put the band (not the centre) on the aim point, with radius and angle error, then the fairness search
        float scale = lerp(0.9f, 1.0f, d);
        float rot = 0.0f;
        if (!req.no_error) {
            scale = clampf(gauss() * lerp(0.15f, 0.03f, d) + scale, 0.6f, 1.0f);
            rot = (lerp(30.0f, 5.0f, d) * gauss3()) * DEG;
        }
        float ux = 1.0f, uy = 0.0f;
        const float tdx = ax - sx, tdy = ay - sy;
        const float tdist = sqrt_pos(tdx * tdx + tdy * tdy);
        if (tdist > 0.0001f) {
            uy = tdy / tdist;
            ux = tdx / tdist;
        }
        const float c = fcos(rot), s = fsin(rot);
        const float rad = req.ring_r > 0.0f ? req.ring_r : 0.0f;
        ay = ay - (rad * (ux * s + uy * c)) * scale;
        ax = ax - (rad * (ux * c - s * uy)) * scale;
        const float max_r = req.range;
        if (max_r > 0.0f) {
            const float cdx = ax - sx, cdy = ay - sy;
            const float cd = sqrt_pos(cdx * cdx + cdy * cdy);
            if (cd > max_r) {
                ay = (cdy / cd) * max_r + sy;
                ax = (cdx / cd) * max_r + sx;
            }
        }
        const float band = req.band > 0.0f ? req.band : rad * 0.105f;
        g.r_in = ((rad - band) - cr) + -4.0f;
        g.r_out = (cr + (rad + band)) + 4.0f;
        g.cx = ax;
        g.cy = ay;
        res.escape_need = make_fair(g, req.px, req.py, last_vx, last_vy, react, budget, sx, sy, max_r);
        res.err = rad * scale;
        const float fy = g.cy, fx = g.cx;
        res.ty = fy;
        res.tx = fx;
        res.push = sqrt_pos((fx - ax) * (fx - ax) + (fy - ay) * (fy - ay));
        const float ddx = fx - sx, ddy = fy - sy;
        const float dd = sqrt_pos(ddx * ddx + ddy * ddy);
        float diry = 0.0f, dirx = 1.0f;
        if (dd > 0.0001f) {
            diry = ddy / dd;
            dirx = ddx / dd;
        }
        res.diry = diry;
        res.dirx = dirx;
    } else {
        // lines and missiles: angle error (radians), narrower inside a fan
        float err = 0.0f, ux = 1.0f, uy = 0.0f;
        const float tdx = ax - ox, tdy = ay - oy;
        const float tdist = sqrt_pos(tdx * tdx + tdy * tdy);
        if (tdist > 0.0001f) {
            uy = tdy / tdist;
            ux = tdx / tdist;
        }
        if (!req.no_error) err = (lerp(5.0f, 0.5f, d) * DEG) * gauss3();
        const u32 fan = req.fan_count;
        if (fan >= 2 && req.fan_spread_deg > 0.0f) {
            const float spread = req.fan_spread_deg * DEG;
            err = clampf(err, spread * -0.25f, spread * 0.25f);
            if (!(fan & 1)) err = (err < 0.0f ? -0.5f : 0.5f) * (spread / (float)(fan - 1)) + err;
        }
        const float c = fcos(err), s = fsin(err);
        res.err = err;
        const float diry = ux * s + uy * c;
        const float dirx = ux * c - s * uy;
        res.diry = diry;
        res.dirx = dirx;
        res.ty = diry * tdist + oy;
        res.tx = dirx * tdist + ox;
    }
}
