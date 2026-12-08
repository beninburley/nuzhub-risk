/*
 * Nuzhub Risk battle engine (singles).
 *
 * Plain-object battle states, turn resolution as exact probability distributions, the Run & Bun AI
 * move scoring (from the community "AI Document for RnB 1.07") and the post-KO switch-in scoring
 * (from the "Post-KO Switch-in AI" sheet). Damage numbers always come from the calc's own
 * `calc.calculate`, so the engine inherits every damage mechanic the calc implements.
 *
 * Exposed as window.NZE.
 */
var NZE = (function () {
	'use strict';

	var STATS = ['atk', 'def', 'spa', 'spd', 'spe'];
	var DOM_STAT = {atk: 'at', def: 'df', spa: 'sa', spd: 'sd', spe: 'sp'};
	var STATUS_NAME = {'': 'Healthy', psn: 'Poisoned', tox: 'Badly Poisoned', brn: 'Burned', par: 'Paralyzed', slp: 'Asleep', frz: 'Frozen'};
	var STATUS_CODE = {Healthy: '', Poisoned: 'psn', 'Badly Poisoned': 'tox', Burned: 'brn', Paralyzed: 'par', Asleep: 'slp', Frozen: 'frz'};

	// Settings that are judgement calls. Kept in one place so they are easy to change once confirmed.
	var CONFIG = {
		plannedRoll: 7,            // roll index (0-15) used for the planned line shown on the cards
		switchKoUsesMaxRoll: true, // post-KO switch-in: "OHKOs" means the highest roll kills
		speedTieAiFaster: true,    // AI treats speed ties as being faster (AI doc)
		paraFullChance: 0.25,
		confusionSelfHit: 1 / 3,
		maxLineStates: 6000,
		maxContStates: 1500,
		maxContTurns: 30
	};

	function G() { return calc.Generations.get(gen); }
	function md(name) { return (window.NZ_MOVES && NZ_MOVES[name]) || null; }

	/* ------------------------------------------------------------------ move groups from the AI doc */

	function set(arr) { var o = {}; arr.forEach(function (x) { o[x] = 1; }); return o; }
	var NEVER_HIGHEST = set(['Explosion', 'Self-Destruct', 'Misty Explosion', 'Final Gambit', 'Relic Song', 'Rollout', 'Meteor Beam',
		'Whirlpool', 'Fire Spin', 'Sand Tomb', 'Magma Storm', 'Infestation', 'Bind', 'Wrap', 'Clamp', 'Snap Trap', 'Thunder Cage', 'Future Sight']);
	var NO_KILL_CHECK = set(['Explosion', 'Self-Destruct', 'Misty Explosion', 'Final Gambit', 'Rollout']);
	var TRAPPING = set(['Whirlpool', 'Fire Spin', 'Sand Tomb', 'Magma Storm', 'Infestation', 'Bind', 'Wrap', 'Clamp', 'Snap Trap', 'Thunder Cage']);
	var SPEED_DROP = set(['Icy Wind', 'Electroweb', 'Rock Tomb', 'Mud Shot', 'Low Sweep', 'Bulldoze']);
	var ATK_DROP = {'Trop Kick': 'P', 'Lunge': 'P', 'Breaking Swipe': 'P', 'Skitter Smack': 'S', 'Snarl': 'S', 'Struggle Bug': 'S', 'Mystical Fire': 'S', 'Spirit Break': 'S'};
	var MOXIE = set(['Moxie', 'Beast Boost', 'Chilling Neigh', 'Grim Neigh', 'As One (Glastrier)', 'As One (Spectrier)']);
	var NO_DROP = set(['Contrary', 'Clear Body', 'White Smoke', 'Full Metal Body']);
	var PROTECT = set(['Protect', 'Detect', "King's Shield", 'Spiky Shield', 'Baneful Bunker', 'Obstruct']);
	var PARA_MOVES = set(['Thunder Wave', 'Stun Spore', 'Glare', 'Nuzzle', 'Zap Cannon']);
	var SLEEP_MOVES = set(['Yawn', 'Dark Void', 'Grass Whistle', 'Sing', 'Hypnosis', 'Lovely Kiss', 'Sleep Powder', 'Spore']);
	var POISON_MOVES = set(['Toxic', 'Poison Powder', 'Poison Gas', 'Toxic Thread']);
	var SETUP_ALL = set(['Power-Up Punch', 'Swords Dance', 'Howl', 'Stuff Cheeks', 'Barrier', 'Acid Armor', 'Iron Defense', 'Cotton Guard',
		'Charge Beam', 'Tail Glow', 'Nasty Plot', 'Cosmic Power', 'Bulk Up', 'Calm Mind', 'Dragon Dance', 'Coil', 'Hone Claws', 'Quiver Dance',
		'Shift Gear', 'Shell Smash', 'Growth', 'Work Up', 'Curse', 'No Retreat', 'Sharpen', 'Meditate', 'Harden', 'Stockpile', 'Defense Curl', 'Withdraw']);
	var OFFENSIVE_SETUP = set(['Dragon Dance', 'Shift Gear', 'Swords Dance', 'Howl', 'Sharpen', 'Meditate', 'Hone Claws']);
	var DEFENSIVE_SETUP = set(['Acid Armor', 'Barrier', 'Cotton Guard', 'Harden', 'Iron Defense', 'Stockpile', 'Cosmic Power', 'Defense Curl', 'Withdraw']);
	var UNAWARE_OK = set(['Power-Up Punch', 'Swords Dance', 'Howl']);
	var RECOVERY = set(['Recover', 'Slack Off', 'Heal Order', 'Soft-Boiled', 'Roost', 'Strength Sap', 'Milk Drink']);
	var SUN_RECOVERY = set(['Morning Sun', 'Synthesis', 'Moonlight']);
	var BOOM = set(['Explosion', 'Self-Destruct', 'Misty Explosion']);
	var HP_MOVES = set(['Eruption', 'Water Spout', 'Flail', 'Reversal', 'Dragon Energy', 'Crush Grip', 'Wring Out', 'Brine', 'Hex', 'Venoshock', 'Facade']);
	var HP_ABILITIES = set(['Blaze', 'Torrent', 'Overgrow', 'Swarm', 'Multiscale', 'Shadow Shield', 'Defeatist']);
	var RESIDUAL_STATUS = set(['psn', 'tox', 'brn']);

	/* ------------------------------------------------------------------ Pokemon objects */

	var bases = {};      // set id -> calc.Pokemon template
	var pokeCache = {};  // state key -> calc.Pokemon
	var dmgCache = {};
	var aiCache = {};
	var field = null;    // calc.Field from the calc's Field panel, you as attacker
	var fieldSwap = null;

	function clearCaches() { pokeCache = {}; dmgCache = {}; aiCache = {}; }

	function base(id) {
		if (!bases[id]) bases[id] = createPokemon(id);
		return bases[id];
	}
	function setBase(id, pokemon) {
		bases[id] = pokemon;
		clearCaches();
	}
	function setField(f) {
		field = f;
		fieldSwap = f.clone().swap();
		clearCaches();
	}
	function speciesName(id) { return String(id).split(' (')[0]; }

	function newMon(id) {
		var b = base(id);
		return {
			id: id, hp: b.maxHP(), maxHp: b.maxHP(), status: '', slp: 0, tox: 0, conf: 0,
			boosts: {atk: 0, def: 0, spa: 0, spd: 0, spe: 0}, item: b.item || '', out: 0, last: '', prot: 0
		};
	}
	function cloneMon(m) {
		return {
			id: m.id, hp: m.hp, maxHp: m.maxHp, status: m.status, slp: m.slp, tox: m.tox, conf: m.conf,
			boosts: {atk: m.boosts.atk, def: m.boosts.def, spa: m.boosts.spa, spd: m.boosts.spd, spe: m.boosts.spe},
			item: m.item, out: m.out, last: m.last, prot: m.prot
		};
	}
	function cloneState(s) {
		return {
			you: s.you.map(cloneMon), foe: s.foe.map(cloneMon), ya: s.ya, fa: s.fa, turn: s.turn,
			srYou: s.srYou, srFoe: s.srFoe, win: s.win, needYou: s.needYou
		};
	}
	function monKey(m) {
		return m.id + ':' + m.hp + ':' + m.status + m.slp + m.tox + m.conf + ':' + m.boosts.atk + m.boosts.def + m.boosts.spa + m.boosts.spd + m.boosts.spe +
			':' + m.item + ':' + m.out + ':' + m.last + ':' + m.prot;
	}
	function stateKey(s) {
		var k = s.ya + '|' + s.fa + '|' + (s.win ? 'W' : '') + (s.needYou ? 'N' : '');
		for (var i = 0; i < s.you.length; i++) k += '|' + monKey(s.you[i]);
		for (var j = 0; j < s.foe.length; j++) k += '|' + monKey(s.foe[j]);
		return k;
	}

	function poke(m) {
		var key = m.id + ':' + m.hp + ':' + m.status + ':' + m.tox + ':' + m.item + ':' + m.boosts.atk + m.boosts.def + m.boosts.spa + m.boosts.spd + m.boosts.spe;
		var p = pokeCache[key];
		if (p) return p;
		var b = base(m.id);
		p = new calc.Pokemon(gen, b.name, {
			level: b.level, ability: b.ability, abilityOn: b.abilityOn, item: m.item || undefined, gender: b.gender, nature: b.nature,
			ivs: b.ivs, evs: b.evs, boosts: m.boosts, originalCurHP: Math.max(0, m.hp), status: m.status,
			toxicCounter: m.tox, teraType: b.teraType, moves: b.moves.slice(), overrides: b.species
		});
		pokeCache[key] = p;
		return p;
	}
	function moveList(m) {
		return base(m.id).moves.map(function (mv, i) { return {i: i, name: mv.name, move: mv}; })
			.filter(function (x) { return x.name && x.name !== '(No Move)'; });
	}
	function moveName(m, mi) { var mv = base(m.id).moves[mi]; return mv ? mv.name : ''; }
	function abilityOf(m) { return base(m.id).ability || ''; }
	function typesOf(m) { return base(m.id).types || []; }
	function hasType(m, t) { return typesOf(m).indexOf(t) > -1; }
	function category(m, mi) {
		var mv = base(m.id).moves[mi];
		return mv ? mv.category : 'Status';
	}
	function isDamaging(m, mi) {
		var c = category(m, mi);
		return c === 'Physical' || c === 'Special';
	}

	function speed(m, isYou) {
		var f = isYou ? field : fieldSwap;
		return calc.getFinalSpeed(G(), poke(m), f, f.attackerSide);
	}

	/* ------------------------------------------------------------------ damage */

	function flatRolls(d) {
		if (typeof d === 'number') { var a = []; for (var i = 0; i < 16; i++) a.push(d); return a; }
		if (Array.isArray(d) && Array.isArray(d[0])) {
			return d[0].map(function (v, i) { var t = 0; for (var k = 0; k < d.length; k++) t += d[k][i] || 0; return t; });
		}
		if (Array.isArray(d) && d.length === 16) return d.slice();
		if (Array.isArray(d)) { var b = []; for (var j = 0; j < 16; j++) b.push(d[Math.min(d.length - 1, j)] || 0); return b; }
		return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
	}
	function hpFlag(m) {
		var ab = abilityOf(m);
		var f = '';
		if (HP_ABILITIES[ab]) f += (m.hp >= m.maxHp ? 'F' : '') + (m.hp * 3 <= m.maxHp ? 'L' : '');
		return f;
	}
	function needsExactHp(m) {
		return base(m.id).moves.some(function (mv) { return HP_MOVES[mv.name]; });
	}
	function dmgKey(m) {
		return m.id + ':' + m.status + ':' + m.item + ':' + m.boosts.atk + m.boosts.def + m.boosts.spa + m.boosts.spd + m.boosts.spe + ':' + hpFlag(m) +
			(needsExactHp(m) ? ':' + m.hp : '');
	}
	// 16 damage rolls of attacker a's move mi into defender d. attackerIsYou picks the field side.
	function rolls(a, d, mi, crit, attackerIsYou) {
		var key = dmgKey(a) + '>' + dmgKey(d) + '#' + mi + (crit ? 'c' : '') + (attackerIsYou ? 'Y' : 'F');
		var r = dmgCache[key];
		if (r) return r;
		var A = poke(a), D = poke(d);
		var mv = A.moves[mi];
		if (!mv || mv.category === 'Status') { r = flatRolls(0); dmgCache[key] = r; return r; }
		if (crit) { mv = mv.clone(); mv.isCrit = true; } else if (mv.isCrit) { mv = mv.clone(); mv.isCrit = false; }
		try {
			r = flatRolls(calc.calculate(gen, A, D, mv, attackerIsYou ? field : fieldSwap).damage);
		} catch (e) {
			r = flatRolls(0);
		}
		dmgCache[key] = r;
		return r;
	}
	function maxRoll(a, d, mi, isYou) { var r = rolls(a, d, mi, false, isYou); return r[15]; }
	function bestMaxRoll(a, d, isYou) {
		var best = 0;
		moveList(a).forEach(function (x) { if (isDamaging(a, x.i)) best = Math.max(best, maxRoll(a, d, x.i, isYou)); });
		return best;
	}
	function canKO(a, d, isYou) { return bestMaxRoll(a, d, isYou) >= d.hp; }

	function accuracy(a, d, mi) {
		var name = moveName(a, mi), data = md(name);
		if (!data || data.a === true) return 1;
		var aa = abilityOf(a), da = abilityOf(d);
		if (aa === 'No Guard' || da === 'No Guard') return 1;
		var acc = data.a;
		if (aa === 'Compound Eyes') acc *= 1.3;
		if (aa === 'Hustle' && category(a, mi) === 'Physical') acc *= 0.8;
		if (a.item === 'Wide Lens') acc *= 1.1;
		if (name === 'Thunder' || name === 'Hurricane') {
			var w = field && field.weather || '';
			if (w.indexOf('Rain') > -1) acc = 100;
			if (w.indexOf('Sun') > -1) acc = 50;
		}
		if (name === 'Blizzard' && field && /Hail|Snow/.test(field.weather || '')) acc = 100;
		return Math.min(1, acc / 100);
	}
	function critChance(a, d, mi) {
		var da = abilityOf(d);
		if (da === 'Battle Armor' || da === 'Shell Armor') return 0;
		var data = md(moveName(a, mi)) || {};
		if (data.wc) return 1;
		if (abilityOf(a) === 'Merciless' && (d.status === 'psn' || d.status === 'tox')) return 1;
		var stage = (data.cr ? data.cr - 1 : 0) + (abilityOf(a) === 'Super Luck' ? 1 : 0) + (a.item === 'Scope Lens' || a.item === 'Razor Claw' ? 1 : 0);
		return [1 / 24, 1 / 8, 1 / 2, 1, 1, 1][Math.min(5, stage)];
	}
	function highCrit(a, mi) { var data = md(moveName(a, mi)) || {}; return (data.cr || 1) > 1; }
	function effectiveness(a, mi, d) {
		var mv = poke(a).moves[mi];
		if (!mv) return 1;
		var e = 1;
		typesOf(d).forEach(function (t) { if (t) e *= calc.getMoveEffectiveness(G(), mv, t, false, false, false); });
		return e;
	}

	/* ------------------------------------------------------------------ distributions */
	// A distribution is an array of entries {s: state, p: probability, t: tags bitmask, c: turn context}.

	var TAG = {ai: 1, crit: 2, roll: 4, miss: 8, sec: 16, tie: 32};
	var TAG_LABEL = [['ai', 'AI choice'], ['crit', 'Crits'], ['roll', 'Damage rolls'], ['miss', 'Misses'], ['sec', 'Secondary effects'], ['tie', 'Speed ties']];

	function merge(list, keepTags) {
		var map = {}, out = [];
		for (var i = 0; i < list.length; i++) {
			var e = list[i];
			if (e.p <= 0) continue;
			var k = stateKey(e.s) + '#' + (keepTags ? e.t : 0) + '#' + (e.c ? e.c.k : '');
			var cur = map[k];
			if (cur) cur.p += e.p;
			else { map[k] = e; if (!keepTags) e.t = 0; out.push(e); }
		}
		return out;
	}
	// opts.planned collapses every random branch to its default outcome.
	function branch(e, options, planned) {
		if (planned) {
			var pick = options[0];
			for (var i = 0; i < options.length; i++) if (options[i].def) { pick = options[i]; break; }
			var res = pick.fn({s: cloneState(e.s), p: e.p, t: e.t, c: e.c});
			return Array.isArray(res) ? res : res ? [res] : [];
		}
		var out = [];
		options.forEach(function (o) {
			if (o.p <= 0) return;
			var n = {s: cloneState(e.s), p: e.p * o.p, t: e.t | (o.tag ? TAG[o.tag] : 0), c: e.c};
			var r = o.fn(n);
			if (Array.isArray(r)) Array.prototype.push.apply(out, r); else if (r) out.push(r);
		});
		return out;
	}
	function flatMap(list, fn) {
		var out = [];
		for (var i = 0; i < list.length; i++) {
			var r = fn(list[i]);
			if (Array.isArray(r)) for (var j = 0; j < r.length; j++) out.push(r[j]); else if (r) out.push(r);
		}
		return out;
	}

	/* ------------------------------------------------------------------ state helpers */

	function side(s, isYou) { return isYou ? s.you[s.ya] : s.foe[s.fa]; }
	function alive(m) { return m && m.hp > 0; }

	function clampBoost(v) { return Math.max(-6, Math.min(6, v)); }
	function applyBoosts(m, boosts, fromFoe) {
		if (!boosts || !alive(m)) return;
		var ab = abilityOf(m);
		Object.keys(boosts).forEach(function (k) {
			if (STATS.indexOf(k) < 0) return;
			var v = boosts[k];
			if (ab === 'Contrary') v = -v;
			if (ab === 'Simple') v *= 2;
			if (v < 0 && fromFoe && NO_DROP[ab] && ab !== 'Contrary') return;
			m.boosts[k] = clampBoost(m.boosts[k] + v);
		});
	}
	function canStatus(m, st, moveNm) {
		if (!alive(m) || m.status) return false;
		var ab = abilityOf(m);
		if (ab === 'Comatose' || ab === 'Purifying Salt') return false;
		if (st === 'par') return !hasType(m, 'Electric') && ab !== 'Limber' && !(moveNm === 'Thunder Wave' && hasType(m, 'Ground'));
		if (st === 'brn') return !hasType(m, 'Fire') && ab !== 'Water Veil' && ab !== 'Water Bubble';
		if (st === 'psn' || st === 'tox') return !hasType(m, 'Poison') && !hasType(m, 'Steel') && ab !== 'Immunity' && ab !== 'Pastel Veil';
		if (st === 'frz') return !hasType(m, 'Ice') && ab !== 'Magma Armor';
		if (st === 'slp') return ab !== 'Insomnia' && ab !== 'Vital Spirit' && ab !== 'Sweet Veil';
		return true;
	}
	function inflict(m, st) {
		m.status = st;
		if (st === 'tox') m.tox = 1;
		if (m.item === 'Lum Berry') { m.status = ''; m.tox = 0; m.item = ''; return; }
		var cure = {par: 'Cheri Berry', slp: 'Chesto Berry', psn: 'Pecha Berry', tox: 'Pecha Berry', brn: 'Rawst Berry', frz: 'Aspear Berry'}[st];
		if (cure && m.item === cure) { m.status = ''; m.tox = 0; m.item = ''; }
	}
	function heal(m, amount) { if (alive(m)) m.hp = Math.min(m.maxHp, m.hp + Math.max(0, Math.floor(amount))); }
	function hurt(m, amount) { if (alive(m)) m.hp = Math.max(0, m.hp - Math.max(0, Math.floor(amount))); }
	function berryCheck(m) {
		if (!alive(m) || m.hp * 2 > m.maxHp) return;
		if (m.item === 'Sitrus Berry') { heal(m, m.maxHp / 4); m.item = ''; }
		else if (m.item === 'Oran Berry') { heal(m, 10); m.item = ''; }
	}

	/* ------------------------------------------------------------------ turn resolution */

	// Order of the two actions this turn. Returns [{p, first: 'you'|'foe', tie}].
	function orderOptions(s, yourMi, aiMi) {
		var y = side(s, true), f = side(s, false);
		var py = (md(moveName(y, yourMi)) || {}).p || 0, pf = (md(moveName(f, aiMi)) || {}).p || 0;
		if (py !== pf) return [{p: 1, first: py > pf ? 'you' : 'foe'}];
		var sy = speed(y, true), sf = speed(f, false);
		var trick = field && field.isTrickRoom;
		if (sy === sf) return [{p: 0.5, first: 'foe', tie: true, def: true}, {p: 0.5, first: 'you', tie: true}];
		var youFirst = trick ? sy < sf : sy > sf;
		return [{p: 1, first: youFirst ? 'you' : 'foe'}];
	}

	// Damage, crits, accuracy and secondary effects of one move. Returns a list of entries.
	function doMove(e, isYou, mi, planned) {
		var s = e.s, a = side(s, isYou), d = side(s, !isYou);
		if (!alive(a)) return [e];
		var name = moveName(a, mi), data = md(name) || {};
		var opts = {planned: planned};

		// Can the attacker act at all?
		if (e.c && e.c.flinch === (isYou ? 'you' : 'foe')) return [e];
		if (a.status === 'slp') {
			if (a.slp > 0) { a.slp -= 1; return [e]; }
			a.status = '';
		}
		if (a.status === 'frz') {
			return branch(e, [
				{p: 0.8, def: true, fn: function (n) { return n; }},
				{p: 0.2, tag: 'sec', fn: function (n) { side(n.s, isYou).status = ''; return act(n, isYou, mi, opts); }}
			], planned);
		}
		var steps = [e];
		if (a.conf > 0) {
			steps = flatMap(steps, function (x) {
				var am = side(x.s, isYou);
				am.conf -= 1;
				if (am.conf <= 0) { am.conf = 0; return x; }
				return branch(x, [
					{p: 1 - CONFIG.confusionSelfHit, def: true, fn: function (n) { return n; }},
					{p: CONFIG.confusionSelfHit, tag: 'sec', fn: function (n) { selfHit(n, isYou); n.c = cx(n.c, {skip: isYou ? 'you' : 'foe'}); return n; }}
				], planned);
			});
		}
		if (a.status === 'par') {
			steps = flatMap(steps, function (x) {
				if (x.c && x.c.skip === (isYou ? 'you' : 'foe')) return x;
				return branch(x, [
					{p: 1 - CONFIG.paraFullChance, def: true, fn: function (n) { return n; }},
					{p: CONFIG.paraFullChance, tag: 'sec', fn: function (n) { n.c = cx(n.c, {skip: isYou ? 'you' : 'foe'}); return n; }}
				], planned);
			});
		}
		return flatMap(steps, function (x) {
			if (x.c && x.c.skip === (isYou ? 'you' : 'foe')) { x.c = cx(x.c, {skip: ''}); return x; }
			return act(x, isYou, mi, opts);
		});
	}
	function cx(c, extra) {
		var n = {};
		if (c) Object.keys(c).forEach(function (k) { n[k] = c[k]; });
		Object.keys(extra).forEach(function (k) { n[k] = extra[k]; });
		n.k = JSON.stringify([n.stage, n.aiMi, n.first, n.flinch, n.skip, n.protect, n.moved]);
		return n;
	}
	function selfHit(n, isYou) {
		var m = side(n.s, isYou);
		var P = poke(m);
		try {
			var mv = new calc.Move(gen, 'Tackle', {overrides: {basePower: 40, type: '???'}});
			var r = flatRolls(calc.calculate(gen, P, P, mv, isYou ? field : fieldSwap).damage);
			hurt(m, r[7]);
		} catch (err) { hurt(m, m.maxHp / 8); }
	}

	function act(e, isYou, mi, opts) {
		var planned = opts.planned;
		var s = e.s, a = side(s, isYou), d = side(s, !isYou);
		var name = moveName(a, mi), data = md(name) || {};
		var me = isYou ? 'you' : 'foe';
		a.last = name;
		e.c = cx(e.c, {moved: (e.c && e.c.moved ? e.c.moved + ',' : '') + me});

		// Protect family
		if (PROTECT[name]) {
			var chance = Math.pow(1 / 3, a.prot);
			return branch(e, [
				{p: chance, def: true, fn: function (n) { side(n.s, isYou).prot += 1; n.c = cx(n.c, {protect: me}); return n; }},
				{p: 1 - chance, tag: 'miss', fn: function (n) { side(n.s, isYou).prot = 0; return n; }}
			], planned);
		}
		a.prot = 0;
		var targetsFoe = data.t !== 'self' && data.t !== 'allySide' && data.t !== 'allyTeam' && data.t !== 'adjacentAllyOrSelf';
		if (targetsFoe && e.c && e.c.protect === (isYou ? 'foe' : 'you')) return [e];
		if (targetsFoe && !alive(d)) return [e];

		var acc = targetsFoe ? accuracy(a, d, mi) : 1;
		return branch(e, [
			{p: acc, def: true, fn: function (n) { return hit(n, isYou, mi, planned); }},
			{p: 1 - acc, tag: 'miss', fn: function (n) {
				var am = side(n.s, isYou);
				if (name === 'High Jump Kick' || name === 'Jump Kick') hurt(am, am.maxHp / 2);
				return n;
			}}
		], planned);
	}

	function hit(e, isYou, mi, planned) {
		var s = e.s, a = side(s, isYou), d = side(s, !isYou);
		var name = moveName(a, mi), data = md(name) || {};
		if (!isDamaging(a, mi)) return statusMove(e, isYou, mi, planned);
		var normal = rolls(a, d, mi, false, isYou), crit = rolls(a, d, mi, true, isYou);
		var pc = critChance(a, d, mi);
		var planVal = normal[CONFIG.plannedRoll];
		var out = [];
		var cases = planned ? [[pc >= 1, 1]] : [[false, 1 - pc], [true, pc]];
		if (planned && pc >= 1) planVal = crit[CONFIG.plannedRoll];
		cases.forEach(function (cc) {
			var isCrit = cc[0], pcrit = cc[1];
			if (pcrit <= 0) return;
			var arr = isCrit ? crit : normal;
			var groups = {};
			if (planned) groups[planVal] = 1;
			else arr.forEach(function (v) { groups[v] = (groups[v] || 0) + 1 / 16; });
			Object.keys(groups).forEach(function (vs) {
				var v = +vs;
				var n = {s: cloneState(e.s), p: e.p * pcrit * groups[vs], t: e.t | (isCrit && pc < 1 ? TAG.crit : 0) | (!isCrit && v > planVal ? TAG.roll : 0), c: e.c};
				applyDamage(n, isYou, mi, v);
				Array.prototype.push.apply(out, secondaries(n, isYou, mi, planned));
			});
		});
		return out;
	}

	function applyDamage(n, isYou, mi, dmg) {
		var a = side(n.s, isYou), d = side(n.s, !isYou);
		var name = moveName(a, mi), data = md(name) || {};
		var before = d.hp;
		if (dmg >= d.hp && d.hp === d.maxHp && (abilityOf(d) === 'Sturdy' || d.item === 'Focus Sash')) {
			dmg = d.hp - 1;
			if (d.item === 'Focus Sash' && abilityOf(d) !== 'Sturdy') d.item = '';
		}
		var dealt = Math.min(before, dmg);
		hurt(d, dmg);
		// resist berries are used up by the hit they weakened
		if (d.item && /Berry$/.test(d.item) && calc.getBerryResistType && calc.getBerryResistType(d.item)) {
			var rt = calc.getBerryResistType(d.item);
			var mv = poke(a).moves[mi];
			if (mv && mv.type === rt && (rt === 'Normal' || effectiveness(a, mi, d) > 1)) d.item = '';
		}
		if (data.dr) heal(a, Math.max(1, dealt * data.dr[0] / data.dr[1]));
		if (data.rc && abilityOf(a) !== 'Rock Head' && abilityOf(a) !== 'Magic Guard') hurt(a, Math.max(1, dealt * data.rc[0] / data.rc[1]));
		if (BOOM[name] || name === 'Memento' || name === 'Final Gambit') a.hp = 0;
		if (a.item === 'Life Orb' && abilityOf(a) !== 'Magic Guard' && abilityOf(a) !== 'Sheer Force') hurt(a, a.maxHp / 10);
		if (data.f && data.f.indexOf('c') > -1 && alive(a) && abilityOf(a) !== 'Magic Guard') {
			if (d.item === 'Rocky Helmet') hurt(a, a.maxHp / 6);
			var dab = abilityOf(d);
			if (dab === 'Rough Skin' || dab === 'Iron Barbs') hurt(a, a.maxHp / 8);
		}
		if (data.sb) applyBoosts(a, data.sb, false);
		berryCheck(d);
		berryCheck(a);
		if (!alive(d) && MOXIE[abilityOf(a)]) applyBoosts(a, {atk: 1}, false);
	}

	function secondaries(n, isYou, mi, planned) {
		var a = side(n.s, isYou), d = side(n.s, !isYou);
		var data = md(moveName(a, mi)) || {};
		if (!data.sec || !alive(d)) return [n];
		if (abilityOf(a) === 'Sheer Force' || abilityOf(d) === 'Shield Dust') return [n];
		var list = [n];
		data.sec.forEach(function (sec) {
			var chance = Math.min(1, (sec.c || 100) / 100 * (abilityOf(a) === 'Serene Grace' ? 2 : 1));
			list = flatMap(list, function (x) {
				var applies = function (y) {
					var aa = side(y.s, isYou), dd = side(y.s, !isYou);
					if (sec.s && canStatus(dd, sec.s)) inflict(dd, sec.s);
					if (sec.v === 'flinch' && !(y.c && y.c.moved && y.c.moved.indexOf(isYou ? 'foe' : 'you') > -1) && abilityOf(dd) !== 'Inner Focus') {
						y.c = cx(y.c, {flinch: isYou ? 'foe' : 'you'});
					}
					if (sec.v === 'confusion' && !dd.conf && abilityOf(dd) !== 'Own Tempo') dd.conf = 3;
					if (sec.b) applyBoosts(dd, sec.b, true);
					if (sec.sb) applyBoosts(aa, sec.sb, false);
					return y;
				};
				if (chance >= 1) return applies(x);
				return branch(x, [
					{p: 1 - chance, def: true, fn: function (y) { return y; }},
					{p: chance, tag: 'sec', fn: applies}
				], planned);
			});
		});
		return list;
	}

	function statusMove(e, isYou, mi, planned) {
		var s = e.s, a = side(s, isYou), d = side(s, !isYou);
		var name = moveName(a, mi), data = md(name) || {};
		if (data.t === 'self' || data.t === 'adjacentAllyOrSelf') {
			if (data.b) applyBoosts(a, data.b, false);
		} else if (data.b) {
			applyBoosts(d, data.b, true);
		}
		if (data.s && canStatus(d, data.s, name)) {
			if (data.s === 'slp') {
				return branch(e, [1, 2, 3].map(function (t, i) {
					return {p: 1 / 3, def: i === 1, fn: function (n) { var dd = side(n.s, !isYou); inflict(dd, 'slp'); dd.slp = t; return n; }};
				}), planned);
			}
			inflict(d, data.s);
		}
		if (data.v === 'confusion' && !d.conf && abilityOf(d) !== 'Own Tempo') {
			return branch(e, [2, 3, 4, 5].map(function (t, i) {
				return {p: 1 / 4, def: i === 1, fn: function (n) { side(n.s, !isYou).conf = t; return n; }};
			}), planned);
		}
		if (data.h) heal(a, a.maxHp * data.h[0] / data.h[1]);
		if (SUN_RECOVERY[name]) heal(a, a.maxHp * (/Sun/.test(field.weather || '') ? 2 / 3 : 1 / 2));
		if (name === 'Rest' && a.hp < a.maxHp && !a.status) { a.hp = a.maxHp; a.status = 'slp'; a.slp = 2; a.tox = 0; }
		if (name === 'Belly Drum' && a.hp * 2 > a.maxHp) { hurt(a, a.maxHp / 2); a.boosts.atk = 6; berryCheck(a); }
		if (name === 'Stealth Rock') { if (isYou) s.srFoe = true; else s.srYou = true; }
		return [e];
	}

	function residual(s) {
		[true, false].forEach(function (isYou) {
			var m = side(s, isYou);
			if (!alive(m)) return;
			var ab = abilityOf(m), w = (field && field.weather) || '';
			if (ab !== 'Magic Guard' && ab !== 'Overcoat' && m.item !== 'Safety Goggles') {
				if (w === 'Sand' && !hasType(m, 'Rock') && !hasType(m, 'Ground') && !hasType(m, 'Steel') && ['Sand Veil', 'Sand Rush', 'Sand Force'].indexOf(ab) < 0) hurt(m, m.maxHp / 16);
				if (w === 'Hail' && !hasType(m, 'Ice') && ['Ice Body', 'Snow Cloak', 'Slush Rush'].indexOf(ab) < 0) hurt(m, m.maxHp / 16);
			}
			if (m.item === 'Leftovers') heal(m, m.maxHp / 16);
			if (m.item === 'Black Sludge') { if (hasType(m, 'Poison')) heal(m, m.maxHp / 16); else hurt(m, m.maxHp / 8); }
			if (ab !== 'Magic Guard' && alive(m)) {
				if (m.status === 'brn') hurt(m, m.maxHp / 16);
				if (m.status === 'psn') { if (ab === 'Poison Heal') heal(m, m.maxHp / 8); else hurt(m, m.maxHp / 8); }
				if (m.status === 'tox') { if (ab === 'Poison Heal') heal(m, m.maxHp / 8); else { hurt(m, m.maxHp * m.tox / 16); m.tox = Math.min(15, m.tox + 1); } }
			}
			berryCheck(m);
		});
	}

	// After the turn: post-KO switch-in for the AI, flags for your side, turn counters.
	function endOfTurn(e) {
		var s = e.s;
		residual(s);
		var f = side(s, false), y = side(s, true);
		if (alive(f)) f.out += 1;
		if (alive(y)) y.out += 1;
		if (!alive(f)) {
			var next = chooseSwitchIn(s);
			if (next < 0) s.win = true;
			else { s.fa = next; enterField(s, false); }
		}
		if (!alive(side(s, true))) s.needYou = true;
		s.turn += 1;
		e.c = null;
		return e;
	}
	function enterField(s, isYou) {
		var m = side(s, isYou);
		m.out = 0; m.prot = 0; m.conf = 0; m.last = '';
		m.boosts = {atk: 0, def: 0, spa: 0, spd: 0, spe: 0};
		if ((isYou ? s.srYou : s.srFoe) && m.item !== 'Heavy-Duty Boots' && abilityOf(m) !== 'Magic Guard') {
			var rockEff = 1;
			try {
				var rock = new calc.Move(gen, 'Rock Throw');
				typesOf(m).forEach(function (t) { if (t) rockEff *= calc.getMoveEffectiveness(G(), rock, t, false, false, false); });
			} catch (err) { rockEff = 1; }
			hurt(m, m.maxHp * rockEff / 8);
		}
	}

	/*
	 * Resolve one turn.
	 *   action: {type: 'move', mi} or {type: 'switch', to}
	 *   aiDist: [{mi, p}] the AI's move choice
	 *   planned: collapse to the planned outcome (AI = aiDist[0], hits, no crits, middle roll, no chance effects)
	 */
	function resolveTurn(state, action, aiDist, planned, keepTags) {
		var start = cloneState(state);
		if (action.type === 'replace') {
			start.ya = action.to;
			start.needYou = false;
			enterField(start, true);
			return [{s: start, p: 1, t: 0, c: null}];
		}
		var aiTop = aiDist.slice().sort(function (x, y) { return y.p - x.p; })[0];
		var list = [];
		(planned ? [aiDist[0]] : aiDist).forEach(function (ai) {
			if (!ai || ai.p <= 0 && !planned) return;
			var e = {s: cloneState(start), p: planned ? 1 : ai.p, t: (!planned && aiTop && ai.mi !== aiTop.mi) ? TAG.ai : 0, c: cx(null, {stage: 0, aiMi: ai.mi})};
			list.push(e);
		});

		// your switch happens first
		if (action.type === 'switch') {
			list.forEach(function (e) {
				var cur = side(e.s, true);
				cur.boosts = {atk: 0, def: 0, spa: 0, spd: 0, spe: 0};
				cur.conf = 0;
				e.s.ya = action.to;
				enterField(e.s, true);
			});
			list = flatMap(list, function (e) { return doMove(e, false, e.c.aiMi, planned); });
			list = merge(list, keepTags);
		} else {
			list = flatMap(list, function (e) {
				var ord = orderOptions(e.s, action.mi, e.c.aiMi);
				return branch(e, ord.map(function (o) {
					return {p: o.p, def: o.def || ord.length === 1, tag: o.tie && o.first === 'foe' ? 'tie' : null, fn: function (n) { n.c = cx(n.c, {first: o.first}); return n; }};
				}), planned);
			});
			list = flatMap(list, function (e) {
				var youFirst = e.c.first === 'you';
				return doMove(e, youFirst, youFirst ? action.mi : e.c.aiMi, planned);
			});
			list = merge(list, keepTags);
			list = flatMap(list, function (e) {
				var youFirst = e.c.first === 'you';
				return doMove(e, !youFirst, !youFirst ? action.mi : e.c.aiMi, planned);
			});
			list = merge(list, keepTags);
		}
		list.forEach(endOfTurn);
		return merge(list, keepTags);
	}

	/* ------------------------------------------------------------------ post-KO switch-in (sheet) */

	function switchScore(c, y) {
		var name = speciesName(c.id);
		var sc = speed(c, false), sy = speed(y, true);
		var faster = CONFIG.speedTieAiFaster ? sc >= sy : sc > sy;
		var cBest = bestMaxRoll(c, y, false), yBest = bestMaxRoll(y, c, true);
		var cOHKO = cBest >= y.hp, yOHKO = yBest >= c.hp;
		var cPct = cBest / y.maxHp, yPct = yBest / c.maxHp;
		if (name === 'Ditto') return 2;
		if ((name === 'Wynaut' || name === 'Wobbuffet') && !(!faster && yOHKO)) return 2;
		if (faster && cOHKO) return 5;
		if (!faster && cOHKO && !yOHKO) return 4;
		if (faster && cPct > yPct) return 3;
		if (!faster && cPct > yPct) return 2;
		if (faster) return 1;
		if (!faster && yOHKO) return -1;
		return 0;
	}
	function chooseSwitchIn(s) {
		var y = side(s, true);
		if (!alive(y)) y = s.you.filter(alive)[0] || y;
		var best = -1, bestScore = -Infinity;
		s.foe.forEach(function (c, i) {
			if (i === s.fa || !alive(c)) return;
			var sc = switchScore(c, y);
			if (sc > bestScore) { bestScore = sc; best = i; }
		});
		return best;
	}
	function switchScores(s) {
		var y = side(s, true);
		return s.foe.map(function (c, i) { return {i: i, id: c.id, alive: alive(c), score: alive(c) && i !== s.fa ? switchScore(c, y) : null}; });
	}

	/* ------------------------------------------------------------------ AI move scoring (AI doc) */

	// Small helpers for random scores: [{v, p}]
	function fixed(v) { return [{v: v, p: 1}]; }
	function two(a, pa, b) { return [{v: a, p: pa}, {v: b, p: 1 - pa}]; }
	function addDist(d, x) { return d.map(function (o) { return {v: o.v + x, p: o.p}; }); }
	function sumDist(d1, d2) {
		var out = [];
		d1.forEach(function (a) { d2.forEach(function (b) { out.push({v: a.v + b.v, p: a.p * b.p}); }); });
		return compact(out);
	}
	function compact(d) {
		var m = {};
		d.forEach(function (o) { m[o.v] = (m[o.v] || 0) + o.p; });
		return Object.keys(m).map(function (k) { return {v: +k, p: m[k]}; });
	}

	function aiContext(s) {
		var A = side(s, false), Y = side(s, true);
		var spA = speed(A, false), spY = speed(Y, true);
		var aiFaster = CONFIG.speedTieAiFaster ? spA >= spY : spA > spY;
		var yMoves = moveList(Y);
		var yMax = yMoves.map(function (x) { return isDamaging(Y, x.i) ? maxRoll(Y, A, x.i, true) : 0; });
		var yBest = Math.max.apply(null, [0].concat(yMax));
		var sturdy = A.hp === A.maxHp && (abilityOf(A) === 'Sturdy' || A.item === 'Focus Sash');
		return {
			s: s, A: A, Y: Y, aiFaster: aiFaster, spA: spA, spY: spY,
			playerKO: yBest >= A.hp && !sturdy, player2HKO: yBest * 2 >= A.hp, player3HKO: yBest * 3 >= A.hp,
			yHasPhys: yMoves.some(function (x) { return category(Y, x.i) === 'Physical'; }),
			yHasSpec: yMoves.some(function (x) { return category(Y, x.i) === 'Special'; }),
			yHasStatus: yMoves.some(function (x) { return category(Y, x.i) === 'Status'; }),
			yHasSound: yMoves.some(function (x) { var d = md(x.name); return d && d.f && d.f.indexOf('s') > -1; }),
			yIncap: Y.status === 'slp' || Y.status === 'frz',
			firstTurn: A.out === 0,
			aiLast: A.last
		};
	}

	function scoreStatus(ctx, mi) {
		var A = ctx.A, Y = ctx.Y, name = moveName(A, mi), data = md(name) || {};
		var yab = abilityOf(Y);
		// "useless" checks
		if (data.s && (Y.status || !canStatus(Y, data.s, name))) return fixed(-20);
		if (data.v === 'confusion' && (Y.conf || yab === 'Own Tempo')) return fixed(-20);
		if (SETUP_ALL[name]) {
			if (ctx.playerKO) return fixed(-20);
			if (yab === 'Unaware' && !UNAWARE_OK[name]) return fixed(-20);
		}
		if (PROTECT[name]) {
			if (A.prot >= 2) return fixed(-20);
			var v = 6;
			if (['psn', 'tox', 'brn'].indexOf(A.status) > -1 || A.conf) v -= 2;
			if (['psn', 'tox', 'brn'].indexOf(Y.status) > -1) v += 1;
			if (ctx.firstTurn) v -= 1;
			if (A.prot === 1) return two(-20, 0.5, v);
			return fixed(v);
		}
		if (name === 'Stealth Rock') { if (ctx.s.srYou) return fixed(-20); return ctx.firstTurn ? two(8, 0.25, 9) : two(6, 0.25, 7); }
		if (name === 'Spikes' || name === 'Toxic Spikes') return ctx.firstTurn ? two(8, 0.25, 9) : two(6, 0.25, 7);
		if (name === 'Sticky Web') return ctx.firstTurn ? two(9, 0.25, 12) : two(6, 0.25, 9);
		if (PARA_MOVES[name]) {
			var paraSpeed = Math.floor(ctx.spY / 4);
			var cond = (ctx.spY > ctx.spA && paraSpeed < ctx.spA) || moveList(A).some(function (x) { return x.name === 'Hex' || ((md(x.name) || {}).sec || []).some(function (q) { return q.v === 'flinch'; }); }) || Y.conf;
			return sumDist(fixed(cond ? 8 : 7), two(-1, 0.5, 0));
		}
		if (name === 'Will-O-Wisp') {
			var bonus = (ctx.yHasPhys ? 1 : 0) + (moveList(A).some(function (x) { return x.name === 'Hex'; }) ? 1 : 0);
			return two(6 + bonus, 0.37, 6);
		}
		if (name === 'Trick' || name === 'Switcheroo') {
			if (['Toxic Orb', 'Flame Orb', 'Black Sludge'].indexOf(A.item) > -1) return two(6, 0.5, 7);
			if (['Iron Ball', 'Lagging Tail', 'Sticky Barb'].indexOf(A.item) > -1) return fixed(7);
			return fixed(5);
		}
		if (SLEEP_MOVES[name]) {
			var sb = 1 + (moveList(A).some(function (x) { return x.name === 'Dream Eater' || x.name === 'Nightmare'; }) &&
				!moveList(Y).some(function (x) { return x.name === 'Snore' || x.name === 'Sleep Talk'; }) ? 1 : 0) +
				(moveList(A).some(function (x) { return x.name === 'Hex'; }) ? 1 : 0);
			return two(6 + sb, 0.25, 6);
		}
		if (POISON_MOVES[name]) {
			var killable = moveList(A).some(function (x) { return isDamaging(A, x.i) && maxRoll(A, Y, x.i, false) >= Y.hp; });
			var pb = 0;
			if (!killable && Y.hp * 5 > Y.maxHp && moveList(A).some(function (x) { return ['Hex', 'Venom Drench', 'Venoshock'].indexOf(x.name) > -1; }) || abilityOf(A) === 'Merciless') {
				if (!moveList(Y).some(function (x) { return isDamaging(Y, x.i); })) pb = 2;
			}
			return two(6 + pb, 0.38, 6);
		}
		var physSetup = name === 'Coil' || name === 'Bulk Up' || name === 'No Retreat';
		var specSetup = name === 'Calm Mind' || name === 'Quiver Dance';
		if (physSetup || specSetup || OFFENSIVE_SETUP[name] || DEFENSIVE_SETUP[name]) {
			var defensive = DEFENSIVE_SETUP[name] || (physSetup && ctx.yHasPhys && !ctx.yHasSpec) || (specSetup && ctx.yHasSpec && !ctx.yHasPhys);
			var slow2 = !ctx.aiFaster && ctx.player2HKO;
			if (!defensive) return fixed(6 + (ctx.yIncap ? 3 : 0) - (slow2 ? 5 : 0));
			var dv = 6 - (slow2 ? 5 : 0);
			var extra = (ctx.yIncap ? 2 : 0);
			var b = data.b || {};
			if (b.def && b.spd && (A.boosts.def < 2 || A.boosts.spd < 2)) extra += 2;
			return two(dv + extra, 0.95, dv);
		}
		if (name === 'Agility' || name === 'Rock Polish' || name === 'Autotomize') return fixed(ctx.aiFaster ? -20 : 7);
		if (name === 'Tail Glow' || name === 'Nasty Plot' || name === 'Work Up') {
			var t = 6;
			if (ctx.yIncap) t += 3;
			else if (!ctx.player3HKO) { t += 1; if (ctx.aiFaster) t += 1; }
			if (!ctx.aiFaster && ctx.player2HKO) t -= 5;
			if (A.boosts.spa >= 2) t -= 1;
			return fixed(t);
		}
		if (name === 'Shell Smash') {
			if (A.boosts.atk >= 1 || A.boosts.atk >= 6 || A.boosts.spa >= 6) return fixed(-20);
			return fixed(6 + (ctx.yIncap ? 3 : 0) + (ctx.playerKO ? -2 : 2));
		}
		if (name === 'Belly Drum') {
			if (ctx.yIncap) return fixed(9);
			return fixed(ctx.player2HKO ? 4 : 8);
		}
		if (name === 'Focus Energy' || name === 'Laser Focus') {
			if (yab === 'Shell Armor' || yab === 'Battle Armor') return fixed(-20);
			var hc = abilityOf(A) === 'Super Luck' || abilityOf(A) === 'Sniper' || A.item === 'Scope Lens' || moveList(A).some(function (x) { return highCrit(A, x.i); });
			return fixed(hc ? 7 : 6);
		}
		if (RECOVERY[name] || SUN_RECOVERY[name] || name === 'Rest') {
			if (A.hp >= A.maxHp) return fixed(-20);
			if (A.hp * 100 >= A.maxHp * 85) return fixed(-6);
			var pct = name === 'Rest' ? 1 : (SUN_RECOVERY[name] && /Sun/.test(field.weather || '') ? 2 / 3 : 1 / 2);
			var should = shouldRecover(ctx, pct);
			if (name === 'Rest') {
				var restGood = A.item === 'Lum Berry' || A.item === 'Chesto Berry' || moveList(A).some(function (x) { return x.name === 'Sleep Talk' || x.name === 'Snore'; }) ||
					abilityOf(A) === 'Shed Skin' || abilityOf(A) === 'Early Bird' || (abilityOf(A) === 'Hydration' && /Rain/.test(field.weather || ''));
				return should.map(function (o) { return {v: o.v ? (restGood ? 8 : 7) : 5, p: o.p}; });
			}
			return compact(should.map(function (o) { return {v: o.v ? 7 : 5, p: o.p}; }));
		}
		if (name === 'Taunt') return fixed(5);
		if (name === 'Encore') {
			if (Y.out === 0 || !Y.last) return fixed(-20);
			var encourage = (md(Y.last) || {}).cat === 'S';
			if (ctx.aiFaster) return fixed(encourage ? 7 : 5);
			return two(6, 0.5, 5);
		}
		if (name === 'Counter' || name === 'Mirror Coat') {
			var split = name === 'Counter' ? 'Physical' : 'Special';
			var only = moveList(Y).filter(function (x) { return isDamaging(Y, x.i); }).every(function (x) { return category(Y, x.i) === split; });
			var base6 = fixed(6);
			if (ctx.playerKO) base6 = fixed(-14);
			if (ctx.playerKO === false && A.hp === A.maxHp && (abilityOf(A) === 'Sturdy' || A.item === 'Focus Sash') && only) base6 = fixed(8);
			if (!ctx.playerKO && only) base6 = sumDist(base6, two(2, 0.8, 0));
			if (ctx.aiFaster) base6 = sumDist(base6, two(-1, 0.25, 0));
			if (ctx.yHasStatus) base6 = sumDist(base6, two(-1, 0.25, 0));
			return base6;
		}
		if (name === 'Substitute') {
			if (A.hp * 2 <= A.maxHp || yab === 'Infiltrator') return fixed(-20);
			var sv = 6 + (Y.status === 'slp' ? 2 : 0) - (ctx.yHasSound ? 8 : 0);
			return sumDist(fixed(sv), two(-1, 0.5, 0));
		}
		if (name === 'Light Screen' || name === 'Reflect') {
			var corr = name === 'Reflect' ? ctx.yHasPhys : ctx.yHasSpec;
			if (!corr) return fixed(6);
			return sumDist(fixed(6 + (A.item === 'Light Clay' ? 1 : 0)), two(1, 0.5, 0));
		}
		if (/Terrain$/.test(name)) return fixed(A.item === 'Terrain Extender' ? 9 : 8);
		if (name === 'Tailwind') return fixed(ctx.spA < ctx.spY ? 9 : 5);
		if (name === 'Trick Room') return fixed(field.isTrickRoom ? -20 : (ctx.spA < ctx.spY ? 10 : 5));
		if (name === 'Destiny Bond') {
			if (ctx.aiFaster && ctx.playerKO) return two(7, 0.81, 6);
			if (!ctx.aiFaster) return two(5, 0.5, 6);
			return fixed(6);
		}
		if (name === 'Memento') {
			if (ctx.s.foe.filter(alive).length <= 1) return fixed(-20);
			var r = A.hp / A.maxHp;
			if (r < 0.1) return fixed(16);
			if (r < 0.33) return two(14, 0.7, 6);
			if (r < 0.66) return two(13, 0.5, 6);
			return two(13, 0.05, 6);
		}
		if (name === 'Baton Pass') {
			if (ctx.s.foe.filter(alive).length <= 1) return fixed(-20);
			var up = STATS.some(function (k) { return A.boosts[k] > 0; });
			return fixed(up ? 14 : 0);
		}
		if (name === 'Imprison') {
			var common = moveList(Y).some(function (x) { return moveList(A).some(function (z) { return z.name === x.name; }); });
			return fixed(common ? 9 : -20);
		}
		if (name === 'Coaching' || name === 'Helping Hand' || name === 'Follow Me' || name === 'Role Play') return fixed(-20);
		return fixed(6);
	}

	function shouldRecover(ctx, pct) {
		var A = ctx.A, Y = ctx.Y;
		if (A.status === 'tox') return fixed(0);
		var yBest = bestMaxRoll(Y, A, true);
		if (yBest >= A.maxHp * pct) return fixed(0);
		var r = A.hp / A.maxHp;
		if (ctx.aiFaster) {
			if (yBest >= A.hp && yBest < Math.min(A.maxHp, A.hp + A.maxHp * pct)) return fixed(1);
			if (yBest < A.hp) {
				if (r < 0.4) return fixed(1);
				if (r < 0.66) return two(1, 0.5, 0);
			}
			return fixed(0);
		}
		if (r < 0.5) return fixed(1);
		if (r < 0.7) return two(1, 0.75, 0);
		return fixed(0);
	}

	// Score of damaging move mi given whether it is (one of) the highest damaging moves and whether it kills.
	function scoreDamaging(ctx, mi, inH, kills) {
		var A = ctx.A, Y = ctx.Y, name = moveName(A, mi), data = md(name) || {};
		var prio = (data.p || 0) > 0;
		var d = fixed(0);
		var special = SPEED_DROP[name] || ATK_DROP[name];
		if (inH) d = two(6, 0.8, 8);
		else if (SPEED_DROP[name]) d = fixed(!NO_DROP[abilityOf(Y)] && !ctx.aiFaster ? 6 : 5);
		else if (ATK_DROP[name]) {
			var has = ATK_DROP[name] === 'P' ? ctx.yHasPhys : ctx.yHasSpec;
			d = fixed(!NO_DROP[abilityOf(Y)] && has ? 6 : 5);
		}
		if (TRAPPING[name]) d = two(6, 0.8, 8);
		if (name === 'Acid Spray') d = addDist(d, 6);
		if (name === 'Future Sight') d = addDist(d, ctx.aiFaster && ctx.playerKO ? 8 : 6);
		if (name === 'Relic Song') d = addDist(d, speciesName(A.id) === 'Meloetta' ? 10 : -20);
		if (name === 'Rollout') d = fixed(7);
		if (name === 'Meteor Beam') d = addDist(d, A.item === 'Power Herb' ? 9 : -20);
		if (kills && !NO_KILL_CHECK[name]) {
			if (name === 'Fell Stinger' && A.boosts.atk < 6) return ctx.aiFaster ? two(21, 0.8, 23) : two(15, 0.8, 17);
			d = addDist(d, ctx.aiFaster || prio ? 6 : 3);
			if (MOXIE[abilityOf(A)]) d = addDist(d, 1);
		}
		if (highCrit(A, mi) && effectiveness(A, mi, Y) > 1) d = sumDist(d, two(1, 0.5, 0));
		if (prio && ctx.playerKO && !ctx.aiFaster) d = addDist(d, 11);
		if (name === 'Sucker Punch' && ctx.aiLast === 'Sucker Punch') d = sumDist(d, two(-20, 0.5, 0));
		if (name === 'Pursuit') {
			if (kills) d = addDist(d, 10);
			else if (Y.hp * 5 < Y.maxHp) d = addDist(d, 10);
			else if (Y.hp * 5 < Y.maxHp * 2) d = sumDist(d, two(8, 0.5, 0));
			if (ctx.aiFaster) d = addDist(d, 3);
		}
		if (name === 'Fake Out') d = addDist(d, ctx.firstTurn && ['Shield Dust', 'Inner Focus'].indexOf(abilityOf(Y)) < 0 ? 9 : -20);
		if (BOOM[name]) {
			if (ctx.s.foe.filter(alive).length <= 1 && ctx.s.you.filter(alive).length > 1) return fixed(-20);
			var r = A.hp / A.maxHp, bd;
			if (r < 0.1) bd = fixed(10);
			else if (r < 0.33) bd = two(8, 0.7, 0);
			else if (r < 0.66) bd = two(7, 0.5, 0);
			else bd = two(7, 0.05, 0);
			if (ctx.s.foe.filter(alive).length <= 1 && ctx.s.you.filter(alive).length <= 1) bd = addDist(bd, -1);
			return bd;
		}
		if (name === 'Final Gambit') {
			if (ctx.aiFaster && A.hp > Y.hp) return fixed(8);
			if (ctx.aiFaster && ctx.playerKO) return fixed(7);
			return fixed(6);
		}
		return d;
	}

	// Probability of each AI move being chosen. Returns [{mi, name, p}] sorted by p.
	function aiMoveOdds(s) {
		var A0 = side(s, false), Y0 = side(s, true);
		var key = monKey(A0) + '>' + monKey(Y0) + '|' + s.foe.filter(alive).length + s.you.filter(alive).length + (s.srYou ? 'R' : '');
		if (aiCache[key]) return aiCache[key];
		var ctx = aiContext(s);
		var A = ctx.A, Y = ctx.Y;
		var mvs = moveList(A);
		if (!mvs.length) return [];
		var dmgMoves = mvs.filter(function (x) { return isDamaging(A, x.i); });
		var n = dmgMoves.length;
		// Each damaging move's roll is drawn independently. Per move: chance it kills, and its roll distribution when it doesn't.
		var info = dmgMoves.map(function (x) {
			var r = rolls(A, Y, x.i, false, false);
			var canKill = !NO_KILL_CHECK[x.name];
			var pk = 0, nk = {};
			r.forEach(function (v) {
				if (canKill && v > 0 && v >= Y.hp) pk += 1 / 16;
				else nk[v] = (nk[v] || 0) + 1 / 16;
			});
			return {pk: pk, nk: nk, elig: !NEVER_HIGHEST[x.name]};
		});
		// Joint distribution of (highest set h, kill set) as bitmasks over dmgMoves.
		// If an eligible move kills, every eligible killing move counts as the highest damaging move.
		var sig = {};
		function addSig(h, kill, p) { if (p > 0) { var k2 = h + ',' + kill; sig[k2] = (sig[k2] || 0) + p; } }
		for (var kill = 0; kill < (1 << n); kill++) {
			var pKill = 1, eligKill = 0, ok = true;
			for (var j = 0; j < n; j++) {
				var kj = kill & (1 << j);
				pKill *= kj ? info[j].pk : 1 - info[j].pk;
				if (kj && info[j].elig) eligKill |= (1 << j);
			}
			if (pKill <= 0) continue;
			if (eligKill) { addSig(eligKill, kill, pKill); continue; }
			// No eligible kill: the highest set is the eligible non-killing moves that share the largest roll.
			var elig = [];
			for (var j2 = 0; j2 < n; j2++) if (info[j2].elig && !(kill & (1 << j2))) elig.push(j2);
			var values = {};
			elig.forEach(function (j3) { Object.keys(info[j3].nk).forEach(function (v) { values[v] = 1; }); });
			var pNone = 1;
			// conditional distributions given "no kill"
			var cond = elig.map(function (j3) {
				var tot = 1 - info[j3].pk, c = {};
				Object.keys(info[j3].nk).forEach(function (v) { c[v] = info[j3].nk[v] / tot; });
				return c;
			});
			Object.keys(values).map(Number).forEach(function (v) {
				if (v <= 0) return;
				// P(max = v and exactly set S hits v) = prod_{S} P(=v) * prod_{others} P(<v)
				var eq = cond.map(function (c) { return c[v] || 0; });
				var lt = cond.map(function (c) { var t = 0; Object.keys(c).forEach(function (w) { if (+w < v) t += c[w]; }); return t; });
				for (var S = 1; S < (1 << elig.length); S++) {
					var p = pKill;
					for (var q = 0; q < elig.length && p > 0; q++) p *= (S & (1 << q)) ? eq[q] : lt[q];
					if (p <= 0) continue;
					var h = 0;
					for (var q2 = 0; q2 < elig.length; q2++) if (S & (1 << q2)) h |= (1 << elig[q2]);
					addSig(h, kill, p);
					pNone -= p / pKill;
				}
			});
			addSig(0, kill, pKill * Math.max(0, pNone));
		}

		var statusDists = {};
		mvs.forEach(function (x) { if (!isDamaging(A, x.i)) statusDists[x.i] = scoreStatus(ctx, x.i); });
		var choose = {};
		mvs.forEach(function (x) { choose[x.i] = 0; });
		Object.keys(sig).forEach(function (k) {
			var parts = k.split(','), h = +parts[0], kill = +parts[1], ps = sig[k];
			var dists = mvs.map(function (x) {
				if (!isDamaging(A, x.i)) return statusDists[x.i];
				var j = dmgMoves.indexOf(x);
				var allZero = rolls(A, Y, x.i, false, false)[15] === 0;
				if (allZero) return fixed(-20);
				return scoreDamaging(ctx, x.i, !!(h & (1 << j)), !!(kill & (1 << j)));
			});
			(function rec2(k2, scores, p) {
				if (k2 === dists.length) {
					var max = Math.max.apply(null, scores), winners = [];
					scores.forEach(function (v, j) { if (v === max) winners.push(j); });
					winners.forEach(function (j) { choose[mvs[j].i] += ps * p / winners.length; });
					return;
				}
				dists[k2].forEach(function (o) { rec2(k2 + 1, scores.concat([o.v]), p * o.p); });
			})(0, [], 1);
		});
		var out = mvs.map(function (x) { return {mi: x.i, name: x.name, p: choose[x.i]}; })
			.sort(function (a, b) { return b.p - a.p || a.mi - b.mi; });
		aiCache[key] = out;
		return out;
	}

	/* ------------------------------------------------------------------ risk */

	// One turn from one state: chance your Pokemon faints, with the sources that led there.
	function turnRisk(state, action, aiDist) {
		var you0 = state.you.map(alive);
		var outs = resolveTurn(state, action, aiDist, false, true);
		var death = 0, foeKO = 0, bySrc = {}, byMon = {};
		outs.forEach(function (e) {
			var died = e.s.you.some(function (m, i) { return you0[i] && !alive(m); });
			if (!alive(side(e.s, false)) || e.s.fa !== state.fa || e.s.win) foeKO += e.p;
			if (!died) return;
			death += e.p;
			e.s.you.forEach(function (m, i) { if (you0[i] && !alive(m)) byMon[m.id] = (byMon[m.id] || 0) + e.p; });
			var tags = TAG_LABEL.filter(function (t) { return e.t & TAG[t[0]]; });
			if (!tags.length) bySrc['Expected'] = (bySrc['Expected'] || 0) + e.p;
			tags.forEach(function (t) { bySrc[t[1]] = (bySrc[t[1]] || 0) + e.p / tags.length; });
		});
		return {death: death, foeKO: foeKO, sources: bySrc, byMon: byMon};
	}

	/*
	 * Exact risk of a whole line. steps: [{action}] in order, from the root state.
	 * A faint of yours is absorbing for the death numbers. For the loss chance, play continues past the end of
	 * the line (and past any faint) with a simple policy: send in your next healthy Pokemon in party order and
	 * use the move with the highest middle roll. Work runs in small slices so the page stays responsive.
	 * Calls onDone({deathByMon, anyDeath, win, loss, unfinished}).
	 */
	function lineRisk(root, steps, onDone, onProgress) {
		var token = {cancelled: false};
		var deathByMon = {}, anyDeath = 0;
		var dist = [{s: cloneState(root), p: 1, t: 0, c: null}];
		var dead = [];
		var k = 0;

		function aiFor(s) { var ai = aiMoveOdds(s); return ai.length ? ai : [{mi: 0, p: 1}]; }
		// Run fn over every entry of list in slices, then call done(results).
		function sliced(list, fn, done) {
			var out = [], i = 0;
			(function slice() {
				if (token.cancelled) return;
				var until = Date.now() + 25;
				while (i < list.length && Date.now() < until) { var r = fn(list[i++]); if (r) Array.prototype.push.apply(out, r); }
				if (i < list.length) return setTimeout(slice, 0);
				done(out);
			})();
		}

		function stepLine() {
			if (token.cancelled) return;
			if (k >= steps.length) return continuation();
			var action = steps[k].action;
			sliced(dist, function (e) {
				var s = e.s;
				if (s.win) return [e];
				var act = action;
				if (act.type === 'replace') {
					// The planned line needed a replacement; where your Pokemon is still standing, treat it as a switch.
					if (!alive(side(s, true))) return resolveTurn(s, act, [], false, false).map(function (o) { o.p *= e.p; return o; });
					act = {type: 'switch', to: act.to};
					if (act.to === s.ya) return [e];
				}
				if (act.type === 'switch' && !alive(s.you[act.to])) return [e];
				var outs = resolveTurn(s, act, aiFor(s), false, false);
				var keep = [];
				outs.forEach(function (o) {
					o.p *= e.p;
					var died = false;
					o.s.you.forEach(function (m, i) {
						if (alive(s.you[i]) && !alive(m)) { deathByMon[m.id] = (deathByMon[m.id] || 0) + o.p; died = true; }
					});
					if (died) { anyDeath += o.p; dead.push(o); } else keep.push(o);
				});
				return keep;
			}, function (next) {
				dist = merge(next, false);
				if (dist.length > CONFIG.maxLineStates) dist = prune(dist, CONFIG.maxLineStates);
				k += 1;
				if (onProgress) onProgress(k / (steps.length + 1));
				setTimeout(stepLine, 0);
			});
		}

		function continuation() {
			var winLine = dist.filter(function (e) { return e.s.win; }).reduce(function (a, e) { return a + e.p; }, 0);
			var cont = prune(merge(dist.concat(dead), false), CONFIG.maxContStates);
			var lossP = 0, winP = 0, turns = 0;
			(function more() {
				if (token.cancelled) return;
				sliced(cont, function (e) {
					var s = e.s;
					if (s.win) { winP += e.p; return null; }
					if (!alive(side(s, true))) {
						var j = -1;
						s.you.forEach(function (m, i) { if (j < 0 && alive(m)) j = i; });
						if (j < 0) { lossP += e.p; return null; }
						return resolveTurn(s, {type: 'replace', to: j}, [], false, false).map(function (o) { o.p *= e.p; return o; });
					}
					var y = side(s, true), f = side(s, false);
					var best = 0, bestV = -1;
					moveList(y).forEach(function (x) { var v = isDamaging(y, x.i) ? rolls(y, f, x.i, false, true)[7] : 0; if (v > bestV) { bestV = v; best = x.i; } });
					return resolveTurn(s, {type: 'move', mi: best}, aiFor(s), false, false).map(function (o) { o.p *= e.p; return o; });
				}, function (next) {
					cont = prune(merge(next, false), CONFIG.maxContStates);
					turns += 1;
					if (cont.length && turns < CONFIG.maxContTurns) return setTimeout(more, 0);
					var unfinished = cont.reduce(function (a, e) { return a + e.p; }, 0);
					onDone({deathByMon: deathByMon, anyDeath: anyDeath, winInLine: winLine, win: winP, loss: lossP, unfinished: unfinished});
				});
			})();
		}
		setTimeout(stepLine, 0);
		return token;
	}
	// Keep the most likely states. The mass that is dropped is reported as "unfinished".
	function prune(d, max) {
		if (d.length <= max) return d;
		d.sort(function (a, b) { return b.p - a.p; });
		return d.slice(0, max);
	}

	/* ------------------------------------------------------------------ planned outcome */

	function plannedTurn(state, action, aiMi) {
		var out = resolveTurn(state, action, [{mi: aiMi, p: 1}], true, false);
		return out[0].s;
	}

	return {
		CONFIG: CONFIG, STATS: STATS, DOM_STAT: DOM_STAT, STATUS_NAME: STATUS_NAME, STATUS_CODE: STATUS_CODE,
		base: base, setBase: setBase, setField: setField, clearCaches: clearCaches,
		newMon: newMon, cloneState: cloneState, stateKey: stateKey, side: side, alive: alive,
		moveList: moveList, moveName: moveName, rolls: rolls, speed: speed, speciesName: speciesName,
		resolveTurn: resolveTurn, plannedTurn: plannedTurn, enterField: enterField,
		aiMoveOdds: aiMoveOdds, chooseSwitchIn: chooseSwitchIn, switchScores: switchScores,
		turnRisk: turnRisk, lineRisk: lineRisk
	};
})();
