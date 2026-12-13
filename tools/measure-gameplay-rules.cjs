#!/usr/bin/env node
/* Second readings of game rules that GAMEPLAY.md first took from too coarse
 * a measurement, or left open.
 *
 * Each section tests one stated rule against the records, and prints the
 * counts that would contradict it beside the ones that bear it out:
 *
 *   range     how far from a pillbox its target is when it fires, by
 *             pixel, and by the side of the pillbox the tank is on
 *   fastest   the densest run of 21 fires of one pillbox at one tank, and
 *             on a one-player log the gaps themselves
 *   hidden    fires at a tank that is hidden in forest, by the time since
 *             that tank's own last shot; and for hidden tanks that have
 *             not fired, how long they sat in range of a hostile pillbox
 *             and how often it fired
 *   turning   ticks per sector (1/16 turn) on rough ground, per log,
 *             beside the log's record cadence, which quantises it
 *   fording   on a one-player log, each stint on river without a boat and
 *             the pairs a "52 ticks, then every 16" rule takes
 *   bases     the model's base armour just before each armour drain and
 *             each shell drain; and how long after arriving on a base the
 *             first drain comes
 *   trees     gaps between one sender's forest regrowths
 *   man       where the man stands when his job is evented, and how long
 *             he stays there afterwards
 *   starts    whether a respawn (and a new man's parachute) sets out from
 *             a start with no tank within 16 squares and no grounded
 *             pillbox within 9
 *   wreck     how far a tank standing still when killed slides as a wreck
 *   walls     every shell on a shot building, replayed through a table that
 *             counts a square's unchanged hits and holds only so many
 *             squares, a new square taking the oldest place: for each
 *             size of table, how many of the hits it calls wrongly
 *             (unchanged while the count is under 3, rubble from then on)
 *
 * Positions are each record's own (a record without a tank position is not
 * used where a position matters), so a reading is at most one record
 * interval stale. Direction-0 pillbox fires are skipped throughout, since
 * their index may be one too high ([E:pill-fire-index]).
 *
 * Usage: node tools/measure-gameplay-rules.cjs [file | directory]...
 * With no argument the committed fixtures are read: the four logs in
 * fixtures/ and the A recording of each game in fixtures/pairs (the B
 * recording is the same game from another machine, and is skipped
 * wherever its A is present).
 *
 * The fastest and turning sections pool their logs by record cadence, and
 * list the logs one by one only when there are no more than PER_LOG_ROWS.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const BoloLog = require(path.join(__dirname, "..", "viewer", "logparse.js"));
const BoloGame = require(path.join(__dirname, "..", "viewer", "game.js"));
const {replay_label} = require("./corpus.cjs");

const MAP_SIZE = 256;
const SEEN_AFTER_SHOT = 200;     /* ticks a pillbox sees a hidden tank after the tank fires */
const SHOT_SLACK = 15;           /* a record interval, allowed on top of that */
const SEEN_NEAR_PX = 48;         /* a pillbox sees a hidden tank this near, 3 squares */
const RANGE_PX = 130;            /* the fire range under test */
const START_TANK_PX = 16 * 16;   /* a start is taken only with no tank this near */
const START_PILL_PX = 9 * 16;    /* and no grounded pillbox this near */
const FORD_GRACE = 52, FORD_EVERY = 16;
const PER_LOG_ROWS = 40;
const TABLE_SIZES = [4, 8, 12, 14, 15, 16, 17, 18, 20, 24, 32, Infinity];
const SHOT_BUILDING = 8;
const HITS_TO_CHANGE = 3;        /* unchanged hits a shot building takes before the next makes rubble */
const ROUGH = new Set([1, 2, 3, 6, 10, 11, 14]);   /* river, swamp, crater, rubble, and the mined three */

function* walk(target) {
	let stat;
	try {
		stat = fs.statSync(target);
	} catch {
		return;
	}
	if (stat.isFile()) {
		yield target;
		return;
	}
	let names = fs.readdirSync(target).sort();
	for (let name of names) {
		if (name.startsWith(".")) continue;
		if (/-B$/.test(name) && names.includes(name.replace(/-B$/, "-A"))) continue;
		yield* walk(path.join(target, name));
	}
}

let args = process.argv.slice(2).filter(a => !a.startsWith("--"));
if (!args.length) args = [path.join(__dirname, "..", "fixtures")];
let files = [];
for (let a of args) files.push(...walk(a));

/* the committed fixtures print under their own names; any other log as
 * corpus.cjs labels it */
function fixture_label(file) {
	let fixtures = path.join(__dirname, "..", "fixtures") + path.sep;
	if (path.resolve(file).startsWith(path.resolve(fixtures) + path.sep)) return path.basename(file);
	return replay_label(file);
}

const CADENCE_GROUPS = ["2-3", "4-7", "8-10", "11-14", "15+"];
function cadence_group(ticks) {
	if (ticks === undefined) return "15+";
	return ticks <= 3 ? "2-3" : ticks <= 7 ? "4-7" : ticks <= 10 ? "8-10" : ticks <= 14 ? "11-14" : "15+";
}

function histogram(values, lo, hi) {
	let counts = new Map();
	for (let v of values) {
		if (lo !== undefined && v < lo) continue;
		if (hi !== undefined && v > hi) continue;
		counts.set(v, (counts.get(v) || 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}:${n}`).join(" ");
}

function row(counts, lo, hi) {
	let out = [];
	for (let v = lo; v <= hi; v++) out.push(`${v}:${counts.get(v) || 0}`);
	return out.join(" ");
}

function quantile(sorted, q) {
	return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null;
}

function friendly_to(s, item, player) {
	if (item.owner === BoloGame.NEUTRAL || item.owner === BoloGame.DEPARTED) return false;
	if (item.owner === player) return true;
	return !(s.alliances[item.owner] & (1 << player)) && !(s.alliances[player] & (1 << item.owner));
}

function occupied(s, x, y) {
	return s.bases.some(b => b.x === x && b.y === y) || s.pills.some(p => p.inTank === null && p.x === x && p.y === y);
}

/* a start with no tank within 16 squares (but_player's own excepted, for
 * its respawn) and no grounded pillbox, alive or dead, within 9 */
function clear_starts(s, time, but_player) {
	return s.starts.map(st => {
		let sx = st.x * 16, sy = st.y * 16;
		for (let i = 0; i < 16; i++) {
			let t = s.tanks[i];
			if (i === but_player || !t || !s.present[i] || t.dead || t.dying || time - t.lastSeen > 500) continue;
			if (Math.hypot(t.x * 16 + t.px - sx, t.y * 16 + t.py - sy) < START_TANK_PX) return false;
		}
		for (let p of s.pills) {
			if (p.inTank === null && Math.hypot(p.x * 16 - sx, p.y * 16 - sy) < START_PILL_PX) return false;
		}
		return true;
	});
}

/* A table of unchanged-hit counts for `size` squares. A square not in it
 * takes the next place round the table, whatever is there; a square's
 * change empties its count and leaves it its place. */
function new_table(size) {
	return {size, next: 0, keys: [], hits: [], where: new Map(), wrong: 0};
}

function table_count(t, key) {
	let i = t.where.get(key);
	return i === undefined ? 0 : t.hits[i];
}

function table_add(t, key) {
	let i = t.where.get(key);
	if (i === undefined) {
		i = t.next;
		t.next = t.size === Infinity ? t.next + 1 : (t.next + 1) % t.size;
		if (t.keys[i] !== undefined) t.where.delete(t.keys[i]);
		t.keys[i] = key;
		t.hits[i] = 0;
		t.where.set(key, i);
	}
	t.hits[i]++;
}

function table_reset(t, key) {
	let i = t.where.get(key);
	if (i !== undefined) t.hits[i] = 0;
}

let total = {
	logs: 0,
	wall_unchanged: 0, wall_rubble: 0, wall_wrong: new Map(TABLE_SIZES.map(size => [size, 0])),
	wall_split: 0, wall_split_16: 0,
	range: new Map(), range_n: 0, range_fine: new Map(), range_fine_n: 0, side: {W: new Map(), N: new Map(), E: new Map(), S: new Map()},
	hidden_fires: 0, hidden_near: 0, hidden_since: [],
	exposure: [[0, 48], [49, 64], [65, 96], [97, 128]].map(([lo, hi]) => ({lo, hi, ticks: 0, fires: 0})),
	rough_steps: 0, rough_span: 0,
	armour_before_armour: [], armour_before_shell: [],
	arrival: [],
	tree_gaps: [], tree_ground: new Map(),
	man_offset: [], man_pause: [], man_pause_fine: [],
	respawns: 0, on_start: 0, mixed: 0, took_clear: 0, by_chance: 0,
	chutes: 0, chute_on_start: 0, chute_mixed: 0, chute_took_clear: 0, chute_by_chance: 0,
	slides: [],
};
let per_log = [];
let solo_notes = [];

function scan(file) {
	let recs;
	try {
		recs = [...BoloLog.records(new Uint8Array(fs.readFileSync(file)))];
	} catch {
		return;
	}
	if (!recs.length) return;
	total.logs++;
	let label = fixture_label(file);
	let node_joins = BoloGame.classify_node_joins(recs);
	let state = BoloGame.initial_state(BoloGame.extract_initial_map(recs, node_joins));
	let solo = new Set(recs.map(r => r.player)).size === 1;

	/* the log's record cadence: the commonest gap between one player's records */
	let cadence = new Map(), last_record = new Array(16).fill(null);
	for (let rec of recs) {
		if (last_record[rec.player] !== null) {
			let gap = rec.time - last_record[rec.player];
			cadence.set(gap, (cadence.get(gap) || 0) + 1);
		}
		last_record[rec.player] = rec.time;
	}
	let common = [...cadence.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]).sort((a, b) => a - b);
	let fine = common.length > 0 && common[0] <= 3;   /* a record every 2-3 ticks: stamps are near exact */

	let fire_times = new Map();                       /* "sender:pill" -> times */
	let last_shot = new Array(16).fill(-Infinity);
	let prev_hidden = new Array(16).fill(false), prev_position = new Array(16).fill(-Infinity);
	let turn = new Array(16).fill(null);
	let rough_single = [], rough_steps = 0, rough_span = 0;
	let off_base = new Array(16).fill(null), drained = new Array(16).fill(true);
	let last_tree = new Array(16).fill(null);
	let job = new Array(16).fill(null);
	let dead = new Array(16).fill(false);
	let man_died = new Array(16).fill(false);
	let live = new Array(16).fill(null), burn = new Array(16).fill(null);
	let ford = null;
	let tables = TABLE_SIZES.map(new_table);
	/* one hit on a shot building, which came out unchanged or as rubble */
	const wall_hit = (key, rubble) => {
		if (rubble) total.wall_rubble++;
		else total.wall_unchanged++;
		let calls = tables.map(t => table_count(t, key) >= HITS_TO_CHANGE);
		tables.forEach((t, i) => {
			if (calls[i] !== rubble) total.wall_wrong.set(t.size, total.wall_wrong.get(t.size) + 1);
		});
		let c16 = calls[TABLE_SIZES.indexOf(16)], c_all = calls[TABLE_SIZES.indexOf(Infinity)];
		if (c16 !== c_all) {
			total.wall_split++;
			if (c16 === rubble) total.wall_split_16++;
		}
	};

	const close_turn = tr => {
		if (!tr || tr.changes.length < 2) return;
		let paused = false;
		for (let i = 1; i < tr.changes.length; i++) {
			rough_single.push(tr.changes[i] - tr.changes[i - 1]);
			if (tr.changes[i] - tr.changes[i - 1] > 45) paused = true;
		}
		if (!paused) {
			rough_span += tr.changes[tr.changes.length - 1] - tr.changes[0];
			rough_steps += tr.changes.length - 1;
		}
	};

	for (let rec of recs) {
		let pl = rec.player;
		let pos = rec.subpackets.find(s => s.type === "tank_position") || null;
		let man = rec.subpackets.find(s => s.type === "lgm_position") || null;
		let chute = rec.subpackets.find(s => s.type === "parachute_position") || null;
		let fired = rec.subpackets.some(s => s.type === "shot_fired");
		/* the sender's record before this one: was it hidden, and when */
		let was_hidden = prev_hidden[pl], was_time = prev_position[pl];

		if (pos) {
			let tx = pos.x * 16 + pos.pixelX, ty = pos.y * 16 + pos.pixelY;
			let cx = (tx + 8) >> 4, cy = (ty + 8) >> 4;
			let ground = state.grid[cy * MAP_SIZE + cx];
			let hidden = pos.hidden && !pos.dying;
			let interval = rec.time - prev_position[pl];

			/* hidden: exposure of a hidden tank that has not fired lately */
			if (hidden && prev_hidden[pl] && interval > 0 && interval <= 30 && rec.time - last_shot[pl] > SEEN_AFTER_SHOT + SHOT_SLACK) {
				let nearest = null, nearest_d = Infinity;
				state.pills.forEach((p, i) => {
					if (!p || p.inTank !== null || !(p.armour > 0) || friendly_to(state, p, pl)) return;
					let d = Math.hypot(tx - p.x * 16, ty - p.y * 16);
					if (d < nearest_d) { nearest_d = d; nearest = i; }
				});
				let band = total.exposure.find(b => nearest_d >= b.lo && nearest_d < b.hi + 1);
				if (band) {
					band.ticks += interval;
					band.fires += rec.subpackets.filter(s => s.type === "pillbox_fires" && s.pillbox === nearest).length;
				}
			}

			/* turning on rough ground */
			let rough = ROUGH.has(ground) && !pos.inBoat && !pos.dying && !occupied(state, cx, cy);
			let tr = turn[pl];
			if (!rough || !tr || rec.time - tr.time > 16) {
				close_turn(tr);
				turn[pl] = rough ? {changes: [], way: 0, dir: pos.direction, time: rec.time} : null;
			} else {
				let step = (pos.direction - tr.dir + 16) & 15;
				if (step === 1 || step === 15) {
					if (tr.way !== step) { close_turn(tr); tr.changes = []; tr.way = step; }
					tr.changes.push(rec.time);
				} else if (step !== 0) {
					close_turn(tr);
					tr.changes = [];
					tr.way = 0;
				}
				tr.dir = pos.direction;
				tr.time = rec.time;
			}

			/* fording, on a one-player log */
			if (solo) {
				let wet = ground === 1 && !pos.inBoat && !pos.dying;
				if (wet && !ford) ford = {from: rec.time};
				if (!wet && ford) {
					let ticks = rec.time - ford.from;
					let pairs = ticks >= FORD_GRACE ? 1 + Math.floor((ticks - FORD_GRACE) / FORD_EVERY) : 0;
					solo_notes.push(`${label} fording: ${ticks} ticks on river without a boat; "${FORD_GRACE} ticks, then every ${FORD_EVERY}" takes ${pairs} pairs`);
					ford = null;
				}
			}

			/* bases: the last record off a base */
			if (pos.dying || !state.bases.some(b => b.x === cx && b.y === cy)) {
				off_base[pl] = rec.time;
				drained[pl] = false;
			}

			/* starts: a respawn */
			if (!pos.dying && dead[pl]) {
				dead[pl] = false;
				total.respawns++;
				let index = state.starts.findIndex(st => st.x * 16 === tx && st.y * 16 === ty);
				if (index >= 0) {
					total.on_start++;
					let clear = clear_starts(state, rec.time, pl);
					let n = clear.filter(Boolean).length;
					if (n > 0 && n < clear.length) {
						total.mixed++;
						if (clear[index]) total.took_clear++;
						total.by_chance += n / clear.length;
					}
				}
			}

			/* wreck */
			if (!pos.dying) {
				if (burn[pl] && live[pl] && live[pl].speed === 0 && burn[pl].n >= 3) {
					total.slides.push(Math.round(Math.hypot(burn[pl].x - live[pl].x, burn[pl].y - live[pl].y)));
				}
				burn[pl] = null;
				live[pl] = {x: tx, y: ty, speed: pos.speed};
			} else {
				if (!burn[pl]) burn[pl] = {n: 0};
				burn[pl].x = tx;
				burn[pl].y = ty;
				burn[pl].n++;
			}

			prev_hidden[pl] = hidden;
			prev_position[pl] = rec.time;
		}

		/* starts: a new man's parachute */
		if (chute && man_died[pl]) {
			man_died[pl] = false;
			total.chutes++;
			let mx = chute.x * 16 + chute.pixelX, my = chute.y * 16 + chute.pixelY;
			let index = state.starts.findIndex(st => Math.abs(st.x * 16 - mx) <= 4 && Math.abs(st.y * 16 - my) <= 4);
			if (index >= 0) {
				total.chute_on_start++;
				let clear = clear_starts(state, rec.time, -1);
				let n = clear.filter(Boolean).length;
				if (n > 0 && n < clear.length) {
					total.chute_mixed++;
					if (clear[index]) total.chute_took_clear++;
					total.chute_by_chance += n / clear.length;
				}
			}
		}

		/* man: the pause after a job */
		if (job[pl] && man) {
			let mx = man.x * 16 + man.pixelX, my = man.y * 16 + man.pixelY;
			if (mx !== job[pl].x || my !== job[pl].y) {
				let pause = rec.time - job[pl].time;
				if (pause < 200) {
					total.man_pause.push(pause);
					if (fine) total.man_pause_fine.push(pause);
				}
				job[pl] = null;
			}
		} else if (job[pl] && !man && rec.time - job[pl].time > 3) {
			job[pl] = null;
		}

		for (let sub of rec.subpackets) {
			switch (sub.type) {
				case "pillbox_fires": {
					let key = `${pl}:${sub.pillbox}`;
					if (!fire_times.has(key)) fire_times.set(key, []);
					fire_times.get(key).push(rec.time);
					if (sub.direction === 0) break;
					let p = state.pills[sub.pillbox];
					if (!p || p.inTank !== null || !pos || pos.dying) break;
					let ex = pos.x * 16 + pos.pixelX - p.x * 16, ey = pos.y * 16 + pos.pixelY - p.y * 16;
					let d = Math.hypot(ex, ey);
					if (d > 160) break;                   /* the model has the pill elsewhere */
					if (pos.hidden) {
						if (!was_hidden || rec.time - was_time > 30) break;
						total.hidden_fires++;
						if (d <= SEEN_NEAR_PX + 2) total.hidden_near++;
						else total.hidden_since.push(rec.time - last_shot[pl]);
						break;
					}
					let px = Math.floor(d);
					total.range_n++;
					total.range.set(px, (total.range.get(px) || 0) + 1);
					if (fine) {
						total.range_fine_n++;
						total.range_fine.set(px, (total.range_fine.get(px) || 0) + 1);
					}
					let side = null;
					if (Math.abs(ey) <= 32 && Math.abs(ex) > 100) side = ex < 0 ? "W" : "E";
					else if (Math.abs(ex) <= 32 && Math.abs(ey) > 100) side = ey < 0 ? "N" : "S";
					if (side) total.side[side].set(px, (total.side[side].get(px) || 0) + 1);
					break;
				}
				case "base_drain": {
					let b = state.bases[sub.base];
					if (b && sub.resource === "armor") total.armour_before_armour.push(b.armour);
					if (b && sub.resource === "shells") total.armour_before_shell.push(b.armour);
					if (!drained[pl] && off_base[pl] !== null) {
						total.arrival.push(rec.time - off_base[pl]);
						drained[pl] = true;
					}
					break;
				}
				case "terrain_change":
					for (let t of tables) table_reset(t, `${sub.x},${sub.y}`);
					if (sub.terrain === 5) {
						if (last_tree[pl] !== null) total.tree_gaps.push(rec.time - last_tree[pl]);
						last_tree[pl] = rec.time;
						let ground = state.grid[sub.y * MAP_SIZE + sub.x];
						total.tree_ground.set(ground, (total.tree_ground.get(ground) || 0) + 1);
					}
					break;
				case "explosion":
					{
						let key = `${sub.x},${sub.y}`;
						if (sub.code === 11) {
							if (state.grid[sub.y * MAP_SIZE + sub.x] === SHOT_BUILDING) wall_hit(key, false);
							for (let t of tables) table_add(t, key);
						} else {
							if (sub.code === 6) wall_hit(key, true);
							for (let t of tables) table_reset(t, key);
						}
					}
					break;
				case "tank_death":
					if (sub.code === 1 || sub.code === 3) dead[pl] = true;
					break;
				case "lgm_death":
				case "pill_dumped_by_dead_lgm":
					man_died[pl] = true;
					break;
			}
			/* man: a job at a square (wall, road, harvest, mine, pill plant) */
			let at_square = (sub.type === "terrain_change" && (sub.terrain === 0 || sub.terrain === 4 || sub.terrain === 7)) ||
				(sub.type === "explosion" && sub.code === 12) || sub.type === "pill_plant";
			if (at_square && man && sub.x !== undefined) {
				let mx = man.x * 16 + man.pixelX, my = man.y * 16 + man.pixelY;
				total.man_offset.push(Math.max(Math.abs(mx - sub.x * 16), Math.abs(my - sub.y * 16)));
				job[pl] = {time: rec.time, x: mx, y: my};
			}
		}

		if (fired) last_shot[pl] = rec.time;
		BoloGame.apply_record(state, rec, null, null, null, node_joins);
	}
	turn.forEach(close_turn);
	total.rough_steps += rough_steps;
	total.rough_span += rough_span;

	let densest = null;
	for (let times of fire_times.values()) {
		for (let i = 0; i + 20 < times.length; i++) {
			let span = times[i + 20] - times[i];
			if (densest === null || span < densest) densest = span;
		}
	}
	per_log.push({label, cadence: common.join("-"), group: cadence_group(common[0]), densest, rough_steps, rough_span, rough_single});

	if (solo) {
		for (let [key, times] of fire_times) {
			let gaps = [];
			for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
			let rested = gaps.filter(g => g >= 95 && g <= 110), floor = gaps.filter(g => g <= 8);
			if (rested.length >= 3) solo_notes.push(`${label} pill ${key.split(":")[1]} rested gaps: ${rested.join(" ")}`);
			if (floor.length >= 8) solo_notes.push(`${label} pill ${key.split(":")[1]} fastest gaps: ${floor.join(" ")}`);
		}
	}
}

for (let file of files) scan(file);

console.log(`logs read: ${total.logs}`);

console.log("\n=== range: pillbox fires at a visible tank, by pixels from pillbox to tank ===");
console.log(`${total.range_n} fires with the tank's position in the same record`);
console.log(`  ${row(total.range, 120, 140)}`);
console.log(`the ${total.range_fine_n} of them in logs with a record every 2-3 ticks, where the position is freshest:`);
console.log(`  ${row(total.range_fine, 120, 140)}`);
console.log("near-axial fires (the other axis within 32 px), by the side the tank is on:");
for (let side of ["W", "N", "E", "S"]) console.log(`  ${side}  ${row(total.side[side], 124, 134)}`);

console.log("\n=== fastest: the densest 21 consecutive fires of one pillbox at one tank ===");
console.log("logs by record cadence, and where the span of their densest 20 gaps falls:");
console.log("cadence   logs    under 90   90-96   97-99   100     101-104   105+");
for (let group of CADENCE_GROUPS) {
	let spans = per_log.filter(l => l.group === group && l.densest !== null).map(l => l.densest);
	if (!spans.length) continue;
	const count = (lo, hi) => String(spans.filter(v => v >= lo && v <= hi).length);
	console.log(`${group.padEnd(10)}${String(spans.length).padEnd(8)}${count(0, 89).padEnd(11)}${count(90, 96).padEnd(8)}${count(97, 99).padEnd(8)}${count(100, 100).padEnd(8)}${count(101, 104).padEnd(10)}${count(105, Infinity)}`);
}
if (per_log.length <= PER_LOG_ROWS) {
	console.log("log               record cadence   span of 20 gaps   ticks per gap");
	for (let l of per_log) {
		console.log(`${l.label.padEnd(18)}${l.cadence.padEnd(17)}${String(l.densest === null ? "-" : l.densest).padEnd(18)}${l.densest === null ? "-" : (l.densest / 20).toFixed(2)}`);
	}
}
console.log("(a ring stamps a burst up to one record interval short, and a stalled ring delivers its backlog under one stamp)");

console.log("\n=== hidden: fires at a tank hidden in forest in this record and its record before ===");
console.log(`${total.hidden_fires} fires; pillbox within ${SEEN_NEAR_PX + 2} px: ${total.hidden_near}`);
let since_edges = [0, 50, 100, 150, 200, 215, 250, 300, 500, 1000, Infinity];
let since_line = [];
for (let i = 0; i + 1 < since_edges.length; i++) {
	let n = total.hidden_since.filter(v => v >= since_edges[i] && v < since_edges[i + 1]).length;
	since_line.push(`${since_edges[i]}${since_edges[i + 1] === Infinity ? "+" : "-" + since_edges[i + 1]}: ${n}`);
}
console.log(`the rest, by ticks since the tank's own last shot:  ${since_line.join("  ")}`);
console.log(`hidden tanks with no shot for ${SEEN_AFTER_SHOT + SHOT_SLACK} ticks, by distance to the nearest live hostile pillbox:`);
for (let b of total.exposure) console.log(`  ${String(b.lo).padStart(3)}-${String(b.hi).padEnd(3)} px  ${String(b.ticks).padStart(6)} ticks  ${b.fires} fires from it`);

console.log("\n=== turning: ticks per sector on rough ground (river, swamp, crater, rubble) ===");
console.log("logs by record cadence:");
console.log("cadence   steps   mean    single steps (ticks:count)");
for (let group of CADENCE_GROUPS) {
	let logs = per_log.filter(l => l.group === group);
	let steps = logs.reduce((n, l) => n + l.rough_steps, 0), span = logs.reduce((n, l) => n + l.rough_span, 0);
	let single = logs.flatMap(l => l.rough_single);
	if (!single.length) continue;
	console.log(`${group.padEnd(10)}${String(steps).padEnd(8)}${(steps ? (span / steps).toFixed(2) : "-").padEnd(8)}${histogram(single, 20, 45)}`);
}
if (per_log.length <= PER_LOG_ROWS) {
	console.log("log               record cadence   steps   mean    single steps (ticks:count)");
	for (let l of per_log) {
		if (!l.rough_single.length) continue;
		console.log(`${l.label.padEnd(18)}${l.cadence.padEnd(17)}${String(l.rough_steps).padEnd(8)}${(l.rough_steps ? (l.rough_span / l.rough_steps).toFixed(1) : "-").padEnd(8)}${histogram(l.rough_single, 0, 45)}`);
	}
}
console.log(`pooled: ${total.rough_steps} steps in ${total.rough_span} ticks, ${(total.rough_span / total.rough_steps).toFixed(2)} ticks per sector (runs with a step over 45 ticks, a pause, left out)`);

console.log("\n=== bases ===");
let aa = total.armour_before_armour;
console.log(`base armour (model) just before an armour drain, ${aa.length} drains: below 15: ${aa.filter(v => v < 15).length}`);
console.log(`  ${histogram(aa, 0, 24)}  25+: ${aa.filter(v => v >= 25).length}`);
let as = total.armour_before_shell;
console.log(`base armour (model) just before a shell drain, ${as.length} drains: below 15: ${as.filter(v => v < 15).length}, below 10: ${as.filter(v => v < 10).length}, below 5: ${as.filter(v => v < 5).length}`);
let ar = total.arrival;
console.log(`first drain after arriving on a base, ticks since the tank's last record off it, ${ar.length} arrivals:`);
console.log(`  under 60: ${ar.filter(v => v < 60).length}  60-99: ${ar.filter(v => v >= 60 && v < 100).length}  100-109: ${ar.filter(v => v >= 100 && v < 110).length}  110-119: ${ar.filter(v => v >= 110 && v < 120).length}  120-149: ${ar.filter(v => v >= 120 && v < 150).length}  150+: ${ar.filter(v => v >= 150).length}`);

console.log("\n=== trees: gaps between one sender's regrowths ===");
let tg = [...total.tree_gaps].sort((a, b) => a - b);
console.log(`${tg.length} gaps: shortest ${tg[0]}, 1% ${quantile(tg, 0.01)}, 10% ${quantile(tg, 0.1)}, median ${quantile(tg, 0.5)}, 90% ${quantile(tg, 0.9)}; under 1000: ${tg.filter(v => v < 1000).length}`);
console.log(`ground the tree grew on (terrain code:count): ${histogram([...total.tree_ground.entries()].flatMap(([k, n]) => new Array(n).fill(k)))}`);

console.log("\n=== man ===");
console.log(`at the job's event, pixels from the square's own position (larger axis), ${total.man_offset.length} jobs: ${histogram(total.man_offset, 0, 16)}`);
console.log(`ticks from the event to his first move, logs with a record every 2-3 ticks: ${histogram(total.man_pause_fine, 0, 45)}`);
console.log(`the same, all logs: ${histogram(total.man_pause, 0, 45)}`);

console.log("\n=== starts ===");
console.log(`respawns: ${total.respawns}, exactly on a start square: ${total.on_start}`);
console.log(`  where some starts were clear and some not: ${total.took_clear} of ${total.mixed} took a clear one (by chance: ${total.by_chance.toFixed(0)})`);
console.log(`parachutes after a man's death: ${total.chutes}, first seen within 4 px of a start: ${total.chute_on_start}`);
console.log(`  where some starts were clear and some not: ${total.chute_took_clear} of ${total.chute_mixed} took a clear one (by chance: ${total.chute_by_chance.toFixed(0)})`);
console.log(`(clear: no tank within ${START_TANK_PX / 16} squares, the respawning player's own excepted, and no grounded pillbox within ${START_PILL_PX / 16})`);

console.log("\n=== wreck: slide of a tank at speed 0 when killed, last live position to last flame ===");
let sl = [...total.slides].sort((a, b) => a - b);
console.log(`${sl.length} wrecks: median ${quantile(sl, 0.5)} px, 90% ${quantile(sl, 0.9)}, longest ${sl[sl.length - 1]}`);
console.log(`  ${histogram(sl.map(v => Math.floor(v / 8) * 8))}  (8 px bins)`);

console.log("\n=== walls: shells on a shot building, called by a table of so many squares ===");
console.log(`${total.wall_unchanged + total.wall_rubble} hits: ${total.wall_unchanged} left it unchanged, ${total.wall_rubble} made rubble`);
console.log("table size   hits called wrongly");
for (let size of TABLE_SIZES) console.log(`${String(size === Infinity ? "no limit" : size).padEnd(13)}${total.wall_wrong.get(size)}`);
console.log(`hits that a table of 16 and one with no limit call differently: ${total.wall_split}; the table of 16 right in ${total.wall_split_16}`);
console.log("(two shells down in one record interval are both called on the count before either, so some error is common to every size)");

if (solo_notes.length) {
	console.log("\n=== one-player logs ===");
	for (let note of solo_notes) console.log(note);
}
