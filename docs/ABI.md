# SLIVER engine ABI (v0.8)

JavaScript (`web/game.js`) talks to two WebAssembly modules. Both have 128 KiB of fixed memory, no imports and a
64 KiB stack. All numbers are 32-bit floats unless marked u32. The shipped v0.8.0 binaries are kept in
`tests/reference/`; `tests/*.diff.mjs` prove the rebuilt ones behave bit-for-bit the same.

## sim.wasm (Rust, `engine/sim`)

| Export | Meaning |
| --- | --- |
| `sim_init(seed)` | Reset everything, default config, player at the arena centre |
| `sim_config(champ_r, move_speed, flash_range, flash_cd, near_gap, invuln)` | Player tuning |
| `sim_reset()` | New run, keeps config |
| `sim_set_player(x, y)` / `sim_cmd_move(x, y)` / `sim_cmd_stop()` | Movement (NaN is ignored, targets are clamped to the arena) |
| `sim_cmd_flash(x, y) -> u32` | Blink up to `flash_range` toward x,y; 0 if on cooldown |
| `sim_spawn(kind, ability, x, y, dx, dy, speed, accel, speed_max, halfw, range, delay) -> id` | Kinds 0 to 2 only; 0 = refused |
| `sim_spawn_ex(... , p0, p1, p2, p3) -> id` | Any kind, with the per-kind parameters below |
| `sim_step(dt)` | Advance the world |
| `sim_proj_ptr/stride/count`, `sim_proj_ex_ptr/stride`, `sim_player_ptr`, `sim_max_proj` | Read-only views (stride 16 / 8 words, 128 projectiles max) |
| `sim_events_ptr/count/clear/dropped`, `sim_events_aux_ptr` | Event queue (256 max): `[type, id, ability, value bits]` |
| `sim_seed()` | Current RNG state |

Event types: 1 hit, 2 dodged (value = gap), 3 near miss, 4 AoE cleared, 5 flash.

Kinds and `p0..p3`: 0 missile; 1 line AoE; 2 circle AoE; 3 returner (return start speed, return accel, return max
speed, overshoot); 4 ring (band half width, active time); 5 charged missile (burst radius, switch distance, new
speed, new half width); 6 trap line (radius, active time, arming time).

## ai.wasm (C++, `engine/ai`)

| Export | Meaning |
| --- | --- |
| `ai_req() -> ptr`, `ai_res() -> ptr` | 30-word request and 22-word result, laid out as `AimReq` / `AimRes` in `ai.cpp` |
| `ai_observe(vx, vy, dt, difficulty)` | Feed the player's velocity every frame (smoothed history for leading) |
| `ai_set_velocity(vx, vy)` | Overwrite the smoothed velocity |
| `ai_aim()` | Fill the result from the request |
| `ai_seed(s)`, `ai_rng_state()` | Deterministic aim error |
| `ai_req_min_dist_off()`, `ai_res_t_window_off()`, `ai_res_escape_need_off()` | Layout checks used by `game.js` |

Since the rebuild, a NaN or infinite request field is read as 0 (its default) instead of hanging the search.

## data.js (Java, `java/src/SkillshotCompiler.java`)

Built from `data/skillshots.csv` and `data/achievements.csv`. The compiler validates every row and derives
`window` (reaction time) and `sidestep` (distance to get clear); see the comment at the top of the compiler.
