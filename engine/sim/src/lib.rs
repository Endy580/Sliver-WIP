//! SLIVER simulation (Rust -> `sim.wasm`).
//!
//! The deterministic core of the game: player movement and Flash, every projectile in flight, and the exact
//! hit / dodge / near-miss decisions. JavaScript drives it through the C ABI exported below and reads the state
//! straight out of linear memory through the `*_ptr()` exports. No allocation, no imports, no randomness.
//!
//! Units are League game units and seconds. The arena is `arena_w` x `arena_h` (2400 x 1350), origin top-left, y down.
//! See `docs/ABI.md` for the full contract. Everything here is `f32` on purpose: the browser build and the tests must
//! agree bit for bit, so keep the order of every arithmetic operation when you edit a formula.
//!
//! Projectile kinds:
//! * 0 `MISSILE`   straight line, optional acceleration up to `speed_max`
//! * 1 `LINE_AOE`  delayed rectangle (beam) that resolves once when its timer ends
//! * 2 `CIRCLE_AOE` delayed circle that resolves once when its timer ends
//! * 3 `RETURNER`  missile that flies out, then flies back to where it was cast (boomerang)
//! * 4 `RING`      ring that forms over `delay`, then stays active for `p1` seconds (hits on the band only)
//! * 5 `CHARGED`   missile that changes speed / width after a distance and can burst at the end of its range
//! * 6 `TRAP_LINE` missile that, at the end of its range, arms into a circular trap that stays for a while

#![allow(clippy::missing_safety_doc)]

#[inline(always)]
fn sqrt(x: f32) -> f32 {
    x.sqrt() // IEEE correctly rounded; compiles to the single `f32.sqrt` instruction
}

pub const MAX_PROJ: usize = 128;
pub const PROJ_STRIDE: usize = 16;
pub const EX_STRIDE: usize = 8;
pub const MAX_EVENTS: usize = 256;
const MAX_ID: u32 = 16_777_215; // ids stay exact in an f32
const NO_GAP: f32 = 1.0e9; // "no closest approach measured yet"
const OFFSCREEN_DODGE_GAP: f32 = 300.0; // a shot that never entered the arena only counts as dodged if it came this close

pub mod kind {
    pub const MISSILE: u32 = 0;
    pub const LINE_AOE: u32 = 1;
    pub const CIRCLE_AOE: u32 = 2;
    pub const RETURNER: u32 = 3;
    pub const RING: u32 = 4;
    pub const CHARGED: u32 = 5;
    pub const TRAP_LINE: u32 = 6;
    pub const LAST: u32 = TRAP_LINE;
}

pub mod ev {
    pub const HIT: u32 = 1;
    pub const DODGED: u32 = 2;
    pub const NEAR: u32 = 3;
    pub const AOE_CLEAR: u32 = 4;
    pub const FLASH: u32 = 5;
}

/// Projectile record fields (stride 16 f32).
pub mod pf {
    pub const X: usize = 0;
    pub const Y: usize = 1;
    pub const DX: usize = 2;
    pub const DY: usize = 3;
    pub const SPEED: usize = 4;
    pub const HALFW: usize = 5; // half width; radius for circles; ring radius for rings
    pub const RANGE: usize = 6; // range left (missiles), length (lines)
    pub const KIND: usize = 7;
    pub const TIMER: usize = 8; // age for missiles, time left for AoEs / rings / traps
    pub const ABILITY: usize = 9;
    pub const MIN_GAP: usize = 10;
    pub const ID: usize = 11;
    pub const ACCEL: usize = 12;
    pub const SPEED_MAX: usize = 13;
    pub const GHOST: usize = 14; // touched the player while invulnerable: no events
    pub const TOTAL: usize = 15; // range as spawned (plus a returner's overshoot)
}

/// Extra record fields for the newer kinds (stride 8 f32).
pub mod xf {
    pub const ORIGIN_X: usize = 0;
    pub const ORIGIN_Y: usize = 1;
    pub const PHASE: usize = 2; // returner: 0 out / 1 back; ring & trap: 0 forming / 1 armed / 2 active; charged: 1 = switched
    pub const P0: usize = 3;
    pub const P1: usize = 4;
    pub const P2: usize = 5;
    pub const ENTERED: usize = 6; // 1 once the projectile has been inside the arena
    pub const P3: usize = 7;
}

/// Player block fields (16 f32).
pub mod plf {
    pub const X: usize = 0;
    pub const Y: usize = 1;
    pub const TX: usize = 2;
    pub const TY: usize = 3;
    pub const VX: usize = 4;
    pub const VY: usize = 5;
    pub const FLASH_CD: usize = 6;
    pub const INVULN: usize = 7;
    pub const MOVING: usize = 8;
    pub const RADIUS: usize = 9;
    pub const HITS: usize = 10;
    pub const TIME: usize = 11;
    pub const FLASHES: usize = 12;
}

#[repr(C)]
pub struct Config {
    pub move_speed: f32,
    pub flash_range: f32,
    pub flash_cd: f32,
    pub near_gap: f32,
    pub invuln_time: f32,
    pub arena_w: f32,
    pub arena_h: f32,
    pub out_margin: f32,
}

const DEFAULT_CONFIG: Config = Config {
    move_speed: 335.0,
    flash_range: 400.0,
    flash_cd: 15.0,
    near_gap: 30.0,
    invuln_time: 0.5,
    arena_w: 2400.0,
    arena_h: 1350.0,
    out_margin: 300.0,
};
const DEFAULT_RADIUS: f32 = 65.0;

#[repr(C)]
pub struct Sim {
    pub next_id: u32,
    pub cfg: Config,
    pub events: [[u32; 4]; MAX_EVENTS],
    pub event_count: u32,
    pub ex: [[f32; EX_STRIDE]; MAX_PROJ],
    pub proj: [[f32; PROJ_STRIDE]; MAX_PROJ],
    pub event_aux: [u32; MAX_EVENTS],
    pub seed: u32,
    pub proj_count: u32,
    pub player: [f32; 16],
    pub events_dropped: u32,
}

impl Sim {
    pub const fn new() -> Sim {
        let mut player = [0.0; 16];
        player[plf::X] = 1200.0;
        player[plf::Y] = 675.0;
        player[plf::TX] = 1200.0;
        player[plf::TY] = 675.0;
        player[plf::RADIUS] = DEFAULT_RADIUS;
        Sim {
            next_id: 1,
            cfg: DEFAULT_CONFIG,
            events: [[0; 4]; MAX_EVENTS],
            event_count: 0,
            ex: [[0.0; EX_STRIDE]; MAX_PROJ],
            proj: [[0.0; PROJ_STRIDE]; MAX_PROJ],
            event_aux: [0; MAX_EVENTS],
            seed: 0,
            proj_count: 0,
            player,
            events_dropped: 0,
        }
    }

    fn radius(&self) -> f32 {
        self.player[plf::RADIUS]
    }

    fn clamp_x(&self, x: f32) -> f32 {
        let r = self.radius();
        if x < r {
            r
        } else if x > self.cfg.arena_w - r {
            self.cfg.arena_w - r
        } else {
            x
        }
    }

    fn clamp_y(&self, y: f32) -> f32 {
        let r = self.radius();
        if y < r {
            r
        } else if y > self.cfg.arena_h - r {
            self.cfg.arena_h - r
        } else {
            y
        }
    }

    pub fn init(&mut self, seed: u32) {
        self.cfg = DEFAULT_CONFIG;
        self.player = [0.0; 16];
        self.player[plf::RADIUS] = DEFAULT_RADIUS;
        self.player[plf::X] = 1200.0;
        self.player[plf::Y] = 675.0;
        self.player[plf::TX] = 1200.0;
        self.player[plf::TY] = 675.0;
        self.seed = seed;
        self.next_id = 1;
        self.proj_count = 0;
        self.event_count = 0;
        self.events_dropped = 0;
    }

    /// Keeps the config and the player radius.
    pub fn reset(&mut self) {
        let r = self.radius();
        self.player = [0.0; 16];
        self.player[plf::RADIUS] = r;
        let (cx, cy) = (self.cfg.arena_w * 0.5, self.cfg.arena_h * 0.5);
        self.player[plf::X] = cx;
        self.player[plf::Y] = cy;
        self.player[plf::TX] = cx;
        self.player[plf::TY] = cy;
        self.next_id = 1;
        self.event_count = 0;
        self.proj_count = 0;
        self.events_dropped = 0;
    }

    pub fn config(&mut self, champ_r: f32, move_speed: f32, flash_range: f32, flash_cd: f32, near_gap: f32, invuln: f32) {
        self.cfg.invuln_time = invuln;
        self.cfg.near_gap = near_gap;
        self.cfg.flash_cd = flash_cd;
        self.cfg.flash_range = flash_range;
        self.cfg.move_speed = move_speed;
        self.player[plf::RADIUS] = champ_r;
    }

    pub fn set_player(&mut self, x: f32, y: f32) {
        let (x, y) = (self.clamp_x(x), self.clamp_y(y));
        let p = &mut self.player;
        p[plf::TX] = x;
        p[plf::X] = x;
        p[plf::VX] = 0.0;
        p[plf::VY] = 0.0;
        p[plf::TY] = y;
        p[plf::Y] = y;
        p[plf::MOVING] = 0.0;
    }

    pub fn cmd_move(&mut self, x: f32, y: f32) {
        if x.is_nan() || y.is_nan() {
            return;
        }
        let (x, y) = (self.clamp_x(x), self.clamp_y(y));
        self.player[plf::TX] = x;
        self.player[plf::MOVING] = 1.0;
        self.player[plf::TY] = y;
    }

    pub fn cmd_stop(&mut self) {
        let p = &mut self.player;
        p[plf::VX] = 0.0;
        p[plf::VY] = 0.0;
        p[plf::TX] = p[plf::X];
        p[plf::TY] = p[plf::Y];
        p[plf::MOVING] = 0.0;
    }

    /// Blink up to `flash_range` toward the cursor. Returns true if Flash was used.
    pub fn cmd_flash(&mut self, cx: f32, cy: f32) -> bool {
        if cx.is_nan() || cy.is_nan() || self.player[plf::FLASH_CD] > 0.0 {
            return false;
        }
        let (x0, y0) = (self.player[plf::X], self.player[plf::Y]);
        let (dx, dy) = (cx - x0, cy - y0);
        let dist = sqrt(dx * dx + dy * dy);
        if dist < 1.0 {
            return false;
        }
        let reach = if dist < self.cfg.flash_range { dist } else { self.cfg.flash_range };
        let nx = self.clamp_x(x0 + (dx / dist) * reach);
        self.player[plf::X] = nx;
        self.player[plf::FLASH_CD] = self.cfg.flash_cd;
        self.player[plf::FLASHES] = self.player[plf::FLASHES] + 1.0;
        let ny = self.clamp_y(y0 + (dy / dist) * reach);
        self.player[plf::Y] = ny;
        let (mx, my) = (nx - x0, ny - y0);
        self.emit(ev::FLASH, 0, 0, sqrt(mx * mx + my * my), 0);
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &mut self, kind: u32, ability: u32, x: f32, y: f32, dx: f32, dy: f32, speed: f32, accel: f32, speed_max: f32,
        halfw: f32, range: f32, delay: f32, p: [f32; 4],
    ) -> u32 {
        if kind > kind::LAST || self.proj_count as usize >= MAX_PROJ {
            return 0;
        }
        let pos0 = |v: f32| if v > 0.0 { v } else { 0.0 };
        let (mut ux, mut uy) = (1.0f32, 0.0f32);
        let len = sqrt(dx * dx + dy * dy);
        if len > 0.000_001 {
            uy = dy / len;
            ux = dx / len;
        }
        let id = self.next_id;
        self.next_id = if id + 1 > MAX_ID { 1 } else { id + 1 };
        let speed_max = if speed_max >= speed { speed_max } else { speed };
        let accel = if accel > 0.0 { accel } else { 0.0 };
        let range_in = range;
        let (range, timer) = match kind {
            kind::MISSILE | kind::CHARGED => (range, 0.0),
            kind::RETURNER => (range + pos0(p[3]), 0.0),
            kind::TRAP_LINE => (range, 0.0),
            _ => (range, delay), // AoEs and rings count down from `delay`
        };
        let i = self.proj_count as usize & (MAX_PROJ - 1);
        let r = &mut self.proj[i];
        r[pf::X] = x;
        r[pf::Y] = y;
        r[pf::DX] = ux;
        r[pf::DY] = uy;
        r[pf::SPEED] = speed;
        r[pf::HALFW] = halfw;
        r[pf::RANGE] = range;
        r[pf::KIND] = kind as f32;
        r[pf::TIMER] = timer;
        r[pf::ABILITY] = ability as f32;
        r[pf::MIN_GAP] = NO_GAP;
        r[pf::ID] = id as f32;
        r[pf::ACCEL] = accel;
        r[pf::SPEED_MAX] = speed_max;
        r[pf::GHOST] = 0.0;
        r[pf::TOTAL] = range;

        let inside = x >= 0.0 && y >= 0.0 && x <= self.cfg.arena_w && y <= self.cfg.arena_h;
        let e = &mut self.ex[i];
        *e = [0.0; EX_STRIDE];
        e[xf::ORIGIN_X] = x;
        e[xf::ORIGIN_Y] = y;
        e[xf::ENTERED] = if inside { 1.0 } else { 0.0 };
        match kind {
            kind::RETURNER => {
                // p0 return speed, p1 return accel, p2 return max speed, p3 overshoot past the aimed range.
                let ret_v0 = pos0(p[0]);
                let ret_accel = pos0(p[1]);
                let mut ret_max = if p[2] > 0.0 { p[2] } else { speed };
                ret_max = if ret_max < ret_v0 { ret_v0 } else { ret_max };
                ret_max = if ret_max > 0.0 { ret_max } else { 1.0 };
                // no start speed and no acceleration would never come back: start at the max speed instead
                e[xf::P0] = if ret_v0 == 0.0 { if ret_accel == 0.0 { ret_max } else { ret_v0 } } else { ret_v0 };
                e[xf::P1] = ret_accel;
                e[xf::P2] = ret_max;
                e[xf::P3] = self.proj[i][pf::TOTAL] - range_in; // the overshoot actually added to the range
            }
            kind::RING => {
                // p0 band half width, p1 active time. A ring with no forming time starts at once.
                e[xf::P0] = pos0(p[0]);
                e[xf::P1] = pos0(p[1]);
                if !(delay > 0.0) {
                    self.proj[i][pf::TIMER] = 0.0;
                }
            }
            kind::CHARGED => {
                // p0 burst radius at the end (0 = none), p1 distance before the switch, p2 new speed, p3 new half width
                e[xf::P0] = pos0(p[0]);
                e[xf::P1] = pos0(p[1]);
                e[xf::P2] = pos0(p[2]);
                e[xf::P3] = pos0(p[3]);
            }
            kind::TRAP_LINE => {
                // p0 trap radius, p1 trap active time, p2 arming time
                e[xf::P0] = pos0(p[0]);
                e[xf::P1] = pos0(p[1]);
                e[xf::P2] = pos0(p[2]);
            }
            _ => {}
        }
        self.proj_count += 1;
        id
    }

    fn emit(&mut self, ty: u32, id: u32, ability: u32, value: f32, aux: u32) {
        let c = self.event_count as usize;
        if c >= MAX_EVENTS {
            self.events_dropped += 1;
            return;
        }
        self.event_aux[c] = aux;
        self.events[c] = [ty, id, ability, value.to_bits()];
        self.event_count += 1;
    }

    /// The player takes a hit, unless already invulnerable, in which case the projectile turns into a ghost.
    /// Returns true if it was a real hit.
    fn hit_or_ghost(&mut self, i: usize, id: u32, ability: u32, gap: f32, aux: u32) -> bool {
        if self.player[plf::INVULN] > 0.0 {
            self.proj[i][pf::GHOST] = 1.0;
            return false;
        }
        self.emit(ev::HIT, id, ability, gap, aux);
        self.player[plf::INVULN] = self.cfg.invuln_time;
        self.player[plf::HITS] = self.player[plf::HITS] + 1.0;
        true
    }

    /// A projectile ended without touching the player: report the dodge and, if it was close, a near miss.
    fn dodged(&mut self, ty: u32, id: u32, ability: u32, gap: f32, aux: u32) {
        self.emit(ty, id, ability, gap, aux);
        if gap < self.cfg.near_gap {
            self.emit(ev::NEAR, id, ability, gap, aux);
        }
    }

    fn swap_remove(&mut self, i: usize) {
        let last = (self.proj_count as usize - 1) & (MAX_PROJ - 1);
        if i != last {
            self.proj[i] = self.proj[last];
            self.ex[i] = self.ex[last];
        }
        self.proj_count = last as u32;
    }

    pub fn step(&mut self, dt: f32) {
        if !(dt > 0.0) {
            return;
        }
        let p = &mut self.player;
        p[plf::TIME] = dt + p[plf::TIME];
        let cd = p[plf::FLASH_CD] - dt;
        p[plf::FLASH_CD] = if cd < 0.0 { 0.0 } else { cd };
        let inv = p[plf::INVULN] - dt;
        p[plf::INVULN] = if inv < 0.0 { 0.0 } else { inv };

        // 1. the player walks toward the move target (instant turn) and is clamped to the arena
        let (x0, y0) = (p[plf::X], p[plf::Y]);
        let (mut x1, mut y1) = (x0, y0);
        if p[plf::MOVING] > 0.5 {
            let (tx, ty) = (p[plf::TX], p[plf::TY]);
            let (dx, dy) = (tx - x0, ty - y0);
            let dist = sqrt(dx * dx + dy * dy);
            let reach = dt * self.cfg.move_speed;
            if dist <= reach {
                x1 = tx;
                y1 = ty;
                self.player[plf::MOVING] = 0.0;
            } else {
                y1 = y0 + reach * (dy / dist);
                x1 = x0 + reach * (dx / dist);
            }
        }
        let x1 = self.clamp_x(x1);
        let y1 = self.clamp_y(y1);
        let p = &mut self.player;
        p[plf::Y] = y1;
        p[plf::X] = x1;
        let (pdx, pdy) = (x1 - x0, y1 - y0);
        p[plf::VY] = pdy / dt;
        p[plf::VX] = pdx / dt;
        if self.proj_count == 0 {
            return;
        }

        let mv = Move { dt, x0, y0, x1, y1, pdx, pdy };
        let mut i = 0usize;
        while i < self.proj_count as usize {
            // `& (MAX_PROJ - 1)` is a no-op here (i < proj_count <= 128); it lets the compiler drop bounds checks
            let slot = i & (MAX_PROJ - 1);
            match self.step_one(slot, &mv) {
                Fate::Keep => i += 1,
                Fate::Remove => self.swap_remove(slot),
            }
        }
    }

    fn step_one(&mut self, i: usize, mv: &Move) -> Fate {
        let r = self.proj[i];
        let ability = r[pf::ABILITY] as u32;
        let id = r[pf::ID] as u32;
        let k = r[pf::KIND] as u32;
        match k {
            kind::MISSILE => self.step_missile(i, mv, id, ability, Flight::plain(0)),
            kind::CHARGED => {
                // after `p1` units, switch to speed `p2` and half width `p3` (each only if > 0)
                let (e, r) = (&mut self.ex[i], &mut self.proj[i]);
                if e[xf::PHASE] < 0.5 && e[xf::P1] > 0.0 && r[pf::TOTAL] - r[pf::RANGE] >= e[xf::P1] {
                    e[xf::PHASE] = 1.0;
                    if e[xf::P2] > 0.0 {
                        r[pf::SPEED] = e[xf::P2];
                        r[pf::ACCEL] = 0.0;
                        r[pf::SPEED_MAX] = e[xf::P2];
                    }
                    if e[xf::P3] > 0.0 {
                        r[pf::HALFW] = e[xf::P3];
                    }
                }
                self.step_missile(i, mv, id, ability, Flight { returner: false, pass: 0, aux: kind::CHARGED << 8, charged: true })
            }
            kind::RETURNER => {
                let pass = self.ex[i][xf::PHASE] as u32;
                self.step_missile(i, mv, id, ability, Flight { returner: true, pass, aux: pass + (kind::RETURNER << 8), charged: false })
            }
            kind::TRAP_LINE => {
                if self.ex[i][xf::PHASE] < 0.5 {
                    self.step_missile(i, mv, id, ability, Flight::plain(kind::TRAP_LINE << 8))
                } else {
                    self.step_trap(i, mv, id, ability)
                }
            }
            kind::RING => self.step_ring(i, mv, id, ability),
            _ => self.step_aoe(i, k, mv, id, ability),
        }
    }

    /// Kinds 1 and 2: count down, then resolve once against where the player stands.
    fn step_aoe(&mut self, i: usize, k: u32, mv: &Move, id: u32, ability: u32) -> Fate {
        let t = self.proj[i][pf::TIMER] - mv.dt;
        self.proj[i][pf::TIMER] = t;
        if !(t <= 0.0) {
            return Fate::Keep;
        }
        let r = self.proj[i];
        let ry = mv.y1 - r[pf::Y];
        let rx = mv.x1 - r[pf::X];
        let dist = if k == kind::LINE_AOE {
            // distance from the player's centre to the rectangle [0, length] x [-halfw, halfw]
            let (ux, uy) = (r[pf::DX], r[pf::DY]);
            let along = rx * ux + ry * uy;
            let behind = -along;
            let past = along - r[pf::TOTAL];
            let out_along = if past < behind { behind } else { past };
            let out_along = if out_along < 0.0 { 0.0 } else { out_along };
            let cross = rx * uy - ry * ux;
            let side = (if cross < 0.0 { -cross } else { cross }) - r[pf::HALFW];
            let side = if side < 0.0 { 0.0 } else { side };
            sqrt(out_along * out_along + side * side)
        } else {
            sqrt(rx * rx + ry * ry) - r[pf::HALFW]
        };
        let gap = dist - self.radius();
        self.proj[i][pf::MIN_GAP] = gap;
        let aux = k << 8;
        if gap <= 0.0 {
            self.hit_or_ghost(i, id, ability, gap, aux);
        } else {
            self.dodged(ev::AOE_CLEAR, id, ability, gap, aux);
        }
        Fate::Remove
    }

    /// Kind 4: forms for `delay`, then the band (ring radius +- p0) is live for `p1` seconds.
    fn step_ring(&mut self, i: usize, mv: &Move, id: u32, ability: u32) -> Fate {
        let mut t = self.proj[i][pf::TIMER] - mv.dt;
        if !(self.ex[i][xf::PHASE] > 0.5) {
            if t <= 0.0 {
                self.ex[i][xf::PHASE] = 1.0;
                t = t + self.ex[i][xf::P1];
            } else {
                self.proj[i][pf::TIMER] = t;
                return Fate::Keep;
            }
        }
        let r = self.proj[i];
        let (dx, dy) = (mv.x1 - r[pf::X], mv.y1 - r[pf::Y]);
        let off = sqrt(dx * dx + dy * dy) - r[pf::HALFW];
        let gap = ((if off < 0.0 { -off } else { off }) - self.ex[i][xf::P0]) - self.radius();
        self.live_zone(i, mv, id, ability, t, gap, kind::RING << 8)
    }

    /// Kind 6 after its flight: armed (waits `p2`), then a circle of radius p0 is live for `p1` seconds.
    fn step_trap(&mut self, i: usize, mv: &Move, id: u32, ability: u32) -> Fate {
        let phase = self.ex[i][xf::PHASE];
        let mut t = self.proj[i][pf::TIMER] - mv.dt;
        if phase < 1.5 && t <= 0.0 {
            self.ex[i][xf::PHASE] = 2.0;
            t = t + self.ex[i][xf::P1];
        } else if !(phase > 1.5) {
            self.proj[i][pf::TIMER] = t;
            return Fate::Keep;
        }
        let r = self.proj[i];
        let (dx, dy) = (mv.x1 - r[pf::X], mv.y1 - r[pf::Y]);
        let gap = (sqrt(dx * dx + dy * dy) - self.ex[i][xf::P0]) - self.radius();
        self.live_zone(i, mv, id, ability, t, gap, kind::TRAP_LINE << 8)
    }

    /// Shared by rings and traps while they are live: hit on contact, otherwise track the closest approach and report
    /// it when the zone expires.
    #[allow(clippy::too_many_arguments)]
    fn live_zone(&mut self, i: usize, _mv: &Move, id: u32, ability: u32, t: f32, gap: f32, aux: u32) -> Fate {
        if gap <= 0.0 {
            if self.hit_or_ghost(i, id, ability, gap, aux) {
                self.proj[i][pf::TIMER] = t;
                return Fate::Remove;
            }
        } else if gap < self.proj[i][pf::MIN_GAP] {
            self.proj[i][pf::MIN_GAP] = gap;
        }
        if !(t <= 0.0) {
            self.proj[i][pf::TIMER] = t;
            return Fate::Keep;
        }
        if self.proj[i][pf::GHOST] < 0.5 {
            let mg = self.proj[i][pf::MIN_GAP];
            self.dodged(ev::AOE_CLEAR, id, ability, mg, aux);
        }
        self.proj[i][pf::TIMER] = t;
        Fate::Remove
    }

    /// Everything that flies: kinds 0, 3, 5 and 6 before it lands.
    fn step_missile(&mut self, i: usize, mv: &Move, id: u32, ability: u32, f: Flight) -> Fate {
        let r = self.proj[i];
        let (y, x) = (r[pf::Y], r[pf::X]);
        let range_left = r[pf::RANGE];
        let v0 = r[pf::SPEED];
        let vn = v0 + mv.dt * r[pf::ACCEL];
        let v1 = if vn > r[pf::SPEED_MAX] { r[pf::SPEED_MAX] } else { vn };
        let travel = mv.dt * ((v0 + v1) * 0.5);
        let reached = travel >= range_left;
        let d = if reached { range_left } else { travel };
        let mut ny = y + r[pf::DY] * d;
        let mut nx = x + r[pf::DX] * d;
        if f.pass == 1 && reached {
            // a returner on its way back ends exactly where it was cast
            ny = self.ex[i][xf::ORIGIN_Y];
            nx = self.ex[i][xf::ORIGIN_X];
        }

        // exact swept test: closest approach of the two moving circles during this step, so nothing can tunnel
        let oy = mv.y0 - y;
        let ox = mv.x0 - x;
        let rvy = mv.pdy - (ny - y);
        let rvx = mv.pdx - (nx - x);
        let vv = rvy * rvy + rvx * rvx;
        let mut s = 0.0f32;
        if vv > 1.0e-12 {
            let q = -(oy * rvy + ox * rvx) / vv;
            s = if q < 0.0 { 0.0 } else if q > 1.0 { 1.0 } else { q };
        }
        let mut hit = false;
        if self.proj[i][pf::GHOST] < 0.5 {
            let cx = ox + rvx * s;
            let cy = oy + rvy * s;
            let gap = sqrt(cx * cx + cy * cy) - (self.radius() + r[pf::HALFW]);
            if gap <= 0.0 {
                hit = self.hit_or_ghost(i, id, ability, gap, f.aux);
            } else if gap < self.proj[i][pf::MIN_GAP] {
                self.proj[i][pf::MIN_GAP] = gap;
            }
        }
        let rec = &mut self.proj[i];
        rec[pf::RANGE] = range_left - d;
        rec[pf::SPEED] = v1;
        rec[pf::Y] = ny;
        rec[pf::X] = nx;
        rec[pf::TIMER] = mv.dt + rec[pf::TIMER];
        if ny <= self.cfg.arena_h && ny >= 0.0 && nx >= 0.0 && nx <= self.cfg.arena_w {
            self.ex[i][xf::ENTERED] = 1.0;
        }
        if hit {
            return Fate::Remove; // the missile is consumed
        }

        let mut out = false;
        if !f.returner {
            let m = self.cfg.out_margin;
            let oob = nx < -m || ny > self.cfg.arena_h + m || ny < -m || nx > self.cfg.arena_w + m;
            if oob {
                // far outside the arena: gone, unless it never came in and is still heading toward the centre
                let heading_out = (nx - self.cfg.arena_w * 0.5) * self.proj[i][pf::DX]
                    + (ny - self.cfg.arena_h * 0.5) * self.proj[i][pf::DY]
                    > 0.0;
                out = self.ex[i][xf::ENTERED] > 0.5 || heading_out;
            }
            if !out && reached {
                if f.charged && self.ex[i][xf::P0] > 0.0 {
                    return self.burst(i, mv, id, ability, nx, ny, f.aux);
                }
                if self.proj[i][pf::KIND] as u32 == kind::TRAP_LINE {
                    // landed: arm the trap where the missile stopped
                    self.ex[i][xf::PHASE] = 1.0;
                    self.proj[i][pf::SPEED] = 0.0;
                    self.proj[i][pf::TIMER] = self.ex[i][xf::P2];
                    return Fate::Keep;
                }
            }
        }
        if !reached && !out {
            return Fate::Keep;
        }

        let ghost = self.proj[i][pf::GHOST];
        let report = if self.ex[i][xf::ENTERED] > 0.5 {
            ghost < 0.5
        } else {
            ghost < 0.5 && self.proj[i][pf::MIN_GAP] < OFFSCREEN_DODGE_GAP
        };
        if report {
            let mg = self.proj[i][pf::MIN_GAP];
            self.dodged(ev::DODGED, id, ability, mg, f.aux);
        }
        if !(f.returner && f.pass == 0) {
            return Fate::Remove;
        }

        // a returner at the end of its out pass turns around and flies back to where it was cast
        let (bx, by) = (self.ex[i][xf::ORIGIN_X] - nx, self.ex[i][xf::ORIGIN_Y] - ny);
        let back = sqrt(bx * bx + by * by);
        let (e, rec) = (&mut self.ex[i], &mut self.proj[i]);
        if back > 0.001 {
            rec[pf::DX] = bx / back;
            rec[pf::DY] = by / back;
        } else {
            rec[pf::DX] = -rec[pf::DX];
            rec[pf::DY] = -rec[pf::DY];
        }
        e[xf::PHASE] = 1.0;
        rec[pf::RANGE] = back;
        rec[pf::SPEED] = e[xf::P0];
        rec[pf::ACCEL] = e[xf::P1];
        rec[pf::SPEED_MAX] = e[xf::P2];
        rec[pf::MIN_GAP] = NO_GAP;
        rec[pf::GHOST] = 0.0;
        if !(back <= 0.001) {
            return Fate::Keep;
        }
        // already home: the return pass counts as dodged with no closest approach
        self.emit(ev::DODGED, id, ability, NO_GAP, 1 | (kind::RETURNER << 8));
        Fate::Remove
    }

    /// Kind 5 at the end of its range with a burst radius: one circular check, then gone.
    #[allow(clippy::too_many_arguments)]
    fn burst(&mut self, i: usize, mv: &Move, id: u32, ability: u32, nx: f32, ny: f32, aux: u32) -> Fate {
        if !(self.proj[i][pf::GHOST] < 0.5) {
            return Fate::Remove;
        }
        let (dy, dx) = (mv.y1 - ny, mv.x1 - nx);
        let gap = (sqrt(dy * dy + dx * dx) - self.ex[i][xf::P0]) - self.radius();
        if gap <= 0.0 {
            self.hit_or_ghost(i, id, ability, gap, aux);
            return Fate::Remove;
        }
        let mg = self.proj[i][pf::MIN_GAP];
        let closest = if gap < mg { gap } else { mg };
        self.dodged(ev::DODGED, id, ability, closest, aux);
        Fate::Remove
    }
}

impl Sim {
    const fn zeroed() -> Sim {
        Sim {
            next_id: 0,
            cfg: Config { move_speed: 0.0, flash_range: 0.0, flash_cd: 0.0, near_gap: 0.0, invuln_time: 0.0, arena_w: 0.0, arena_h: 0.0, out_margin: 0.0 },
            events: [[0; 4]; MAX_EVENTS],
            event_count: 0,
            ex: [[0.0; EX_STRIDE]; MAX_PROJ],
            proj: [[0.0; PROJ_STRIDE]; MAX_PROJ],
            event_aux: [0; MAX_EVENTS],
            seed: 0,
            proj_count: 0,
            player: [0.0; 16],
            events_dropped: 0,
        }
    }
}

impl Default for Sim {
    fn default() -> Self {
        Sim::new()
    }
}

struct Move {
    dt: f32,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    pdx: f32,
    pdy: f32,
}

#[derive(Clone, Copy)]
struct Flight {
    returner: bool,
    pass: u32,
    aux: u32,
    charged: bool,
}

impl Flight {
    fn plain(aux: u32) -> Flight {
        Flight { returner: false, pass: 0, aux, charged: false }
    }
}

enum Fate {
    Keep,
    Remove,
}

// ---------------------------------------------------------------------------------------------------------------- ABI

// Zeroed until `sim_init` (JS always calls it first), so the module carries no big data segment.
static mut SIM: Sim = Sim::zeroed();

#[inline(always)]
fn sim() -> &'static mut Sim {
    // Safety: wasm is single threaded and JS never re-enters an export.
    unsafe { &mut *core::ptr::addr_of_mut!(SIM) }
}

#[unsafe(no_mangle)]
pub extern "C" fn sim_init(seed: u32) {
    sim().init(seed)
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_config(champ_r: f32, move_speed: f32, flash_range: f32, flash_cd: f32, near_gap: f32, invuln: f32) {
    sim().config(champ_r, move_speed, flash_range, flash_cd, near_gap, invuln)
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_reset() {
    sim().reset()
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_set_player(x: f32, y: f32) {
    sim().set_player(x, y)
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_cmd_move(x: f32, y: f32) {
    sim().cmd_move(x, y)
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_cmd_stop() {
    sim().cmd_stop()
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_cmd_flash(x: f32, y: f32) -> u32 {
    sim().cmd_flash(x, y) as u32
}
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_spawn(
    kind: u32, ability: u32, x: f32, y: f32, dx: f32, dy: f32, speed: f32, accel: f32, speed_max: f32, halfw: f32,
    range: f32, delay: f32,
) -> u32 {
    if kind > kind::CIRCLE_AOE {
        return 0;
    }
    sim().spawn(kind, ability, x, y, dx, dy, speed, accel, speed_max, halfw, range, delay, [0.0; 4])
}
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_spawn_ex(
    kind: u32, ability: u32, x: f32, y: f32, dx: f32, dy: f32, speed: f32, accel: f32, speed_max: f32, halfw: f32,
    range: f32, delay: f32, p0: f32, p1: f32, p2: f32, p3: f32,
) -> u32 {
    sim().spawn(kind, ability, x, y, dx, dy, speed, accel, speed_max, halfw, range, delay, [p0, p1, p2, p3])
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_step(dt: f32) {
    sim().step(dt)
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_proj_count() -> u32 {
    sim().proj_count
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_proj_ptr() -> u32 {
    sim().proj.as_ptr() as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_proj_ex_ptr() -> u32 {
    sim().ex.as_ptr() as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_player_ptr() -> u32 {
    sim().player.as_ptr() as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_events_ptr() -> u32 {
    sim().events.as_ptr() as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_events_aux_ptr() -> u32 {
    sim().event_aux.as_ptr() as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_events_count() -> u32 {
    sim().event_count
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_events_clear() {
    let s = sim();
    s.events_dropped = 0;
    s.event_count = 0;
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_events_dropped() -> u32 {
    sim().events_dropped
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_proj_stride() -> u32 {
    PROJ_STRIDE as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_proj_ex_stride() -> u32 {
    EX_STRIDE as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_max_proj() -> u32 {
    MAX_PROJ as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn sim_seed() -> u32 {
    sim().seed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> Box<Sim> {
        let mut s = Box::new(Sim::zeroed());
        s.init(7);
        s.config(52.0, 335.0, 400.0, 2.0, 40.0, 0.0);
        s.set_player(1200.0, 675.0);
        s
    }
    fn events(s: &Sim) -> Vec<u32> {
        (0..s.event_count as usize).map(|i| s.events[i][0]).collect()
    }
    fn run(s: &mut Sim, secs: f32) -> Vec<u32> {
        let mut all = vec![];
        for _ in 0..(secs * 120.0) as usize {
            s.step(1.0 / 120.0);
            all.extend(events(s));
            s.event_count = 0;
        }
        all
    }
    /// A 1200 u/s missile from 800 units to the left, aimed at the player.
    fn missile_at_player(s: &mut Sim) -> u32 {
        s.spawn(kind::MISSILE, 0, 400.0, 675.0, 1.0, 0.0, 1200.0, 0.0, 1200.0, 70.0, 1300.0, 0.0, [0.0; 4])
    }

    #[test]
    fn standing_still_gets_hit() {
        let mut s = fresh();
        assert_ne!(missile_at_player(&mut s), 0);
        let ev = run(&mut s, 1.5);
        assert!(ev.contains(&ev::HIT), "events: {ev:?}");
        assert!(!ev.contains(&ev::DODGED));
    }

    #[test]
    fn sidestepping_in_time_dodges() {
        let mut s = fresh();
        missile_at_player(&mut s);
        s.cmd_move(1200.0, 400.0); // straight up, out of the missile's path
        let ev = run(&mut s, 1.5);
        assert!(!ev.contains(&ev::HIT), "events: {ev:?}");
        assert!(ev.contains(&ev::DODGED) || ev.contains(&ev::NEAR), "events: {ev:?}");
    }

    #[test]
    fn flash_blinks_at_most_its_range_and_has_a_cooldown() {
        let mut s = fresh();
        assert!(s.cmd_flash(2000.0, 675.0));
        let moved = s.player[plf::X] - 1200.0;
        assert!(moved > 0.0 && moved <= 400.0 + 1e-3, "moved {moved}");
        assert!(!s.cmd_flash(400.0, 675.0), "second flash must be on cooldown");
        run(&mut s, 2.1);
        assert!(s.cmd_flash(400.0, 675.0), "flash is back after the cooldown");
    }

    #[test]
    fn player_stays_inside_the_arena() {
        let mut s = fresh();
        s.cmd_move(-5000.0, 99999.0);
        run(&mut s, 30.0);
        let (x, y) = (s.player[plf::X], s.player[plf::Y]);
        assert!(x >= 0.0 && x <= s.cfg.arena_w && y >= 0.0 && y <= s.cfg.arena_h, "player at {x},{y}");
    }

    #[test]
    fn nan_move_is_ignored() {
        let mut s = fresh();
        s.cmd_move(f32::NAN, 10.0);
        run(&mut s, 0.5);
        assert_eq!((s.player[plf::X], s.player[plf::Y]), (1200.0, 675.0));
    }

    #[test]
    fn circle_zone_hits_inside_and_clears_outside() {
        let mut s = fresh();
        s.spawn(kind::CIRCLE_AOE, 0, 1200.0, 675.0, 1.0, 0.0, 0.0, 0.0, 0.0, 200.0, 0.0, 0.5, [0.0; 4]);
        assert!(run(&mut s, 1.0).contains(&ev::HIT));
        let mut s = fresh();
        s.spawn(kind::CIRCLE_AOE, 0, 1800.0, 675.0, 1.0, 0.0, 0.0, 0.0, 0.0, 200.0, 0.0, 0.5, [0.0; 4]);
        let ev = run(&mut s, 1.0);
        assert!(!ev.contains(&ev::HIT), "events: {ev:?}");
    }

    #[test]
    fn projectile_pool_is_capped() {
        let mut s = fresh();
        for _ in 0..MAX_PROJ {
            assert_ne!(missile_at_player(&mut s), 0);
        }
        assert_eq!(missile_at_player(&mut s), 0, "spawn past the cap must fail, not overwrite");
        assert_eq!(s.proj_count as usize, MAX_PROJ);
    }

    #[test]
    fn unknown_kind_is_rejected() {
        let mut s = fresh();
        assert_eq!(s.spawn(99, 0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 1.0, 1.0, 0.0, [0.0; 4]), 0);
    }
}
