/*
 * Nuzhub Risk planner layer.
 *
 * Builds the fight bar, the turn timeline, the turn row and the whiteboard around the Run & Bun calc.
 * The battle maths lives in nz_engine.js (window.NZE); damage always comes from the calc itself.
 *
 * The plan is a tree of turns. Each turn stores the battle state it starts from, your action, the move
 * the opponent was assumed to use, the planned end state (no crits, middle roll, no chance effects) and
 * the exact risk of that turn. The timeline shows the path from the first turn to the selected line's tip.
 */
(function () {
	'use strict';

	var SPRITE = 'https://raw.githubusercontent.com/May8th1995/sprites/master/';
	var $ = window.jQuery;
	var E = window.NZE;

	function el(id) { return document.getElementById(id); }
	function esc(s) {
		return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
			return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
		});
	}
	function sprite(name) {
		if (!name) return '';
		if (name === 'Aegislash-Shield') name = 'Aegislash';
		if (name === 'Zygarde-10%') name = 'Zygarde-10%25';
		return SPRITE + name + '.png';
	}
	function speciesOf(setId) { return String(setId || '').split(' (')[0]; }
	function trainerOf(setId) {
		var m = String(setId || '').match(/\(([^)]*)\)\s*$/);
		return m ? m[1] : '';
	}
	function pct(p) {
		if (p == null || isNaN(p)) return '–';
		var v = p * 100;
		if (v === 0) return '0%';
		if (v > 0 && v < 0.1) return '<0.1%';
		if (v > 99.9 && v < 100) return '>99.9%';
		return (v < 10 ? v.toFixed(1) : Math.round(v)) + '%';
	}
	function riskClass(p) { return p < 0.05 ? 'nz-risk-lo' : p < 0.15 ? 'nz-risk-md' : 'nz-risk-hi'; }
	function hpPct(m) { return m.maxHp ? Math.max(0, Math.round(m.hp / m.maxHp * 100)) : 0; }
	function hpColor(p) { return p > 50 ? 'var(--nz-emerald)' : p > 20 ? 'var(--nz-warning)' : 'var(--nz-danger)'; }

	/* ------------------------------------------------------------------ trainers */

	var trainers = [];
	var trainerByName = {};

	function buildTrainerList() {
		if (typeof SETDEX_SS === 'undefined') return;
		Object.keys(SETDEX_SS).forEach(function (species) {
			var sets = SETDEX_SS[species];
			Object.keys(sets).forEach(function (tName) {
				var s = sets[tName];
				if (typeof s.index !== 'number') return;
				var t = trainerByName[tName];
				if (!t) {
					t = trainerByName[tName] = {name: tName, index: s.index, level: 0, count: 0};
					trainers.push(t);
				}
				t.index = Math.min(t.index, s.index);
				t.level = Math.max(t.level, s.level || 0);
				t.count++;
			});
		});
		trainers.sort(function (a, b) { return a.index - b.index; });
		var sel = el('nz-trainer');
		sel.innerHTML = trainers.map(function (t) {
			return '<option value="' + t.index + '">' + esc(t.name) + '</option>';
		}).join('');
		sel.addEventListener('change', function () {
			if (tree.order.length && !window.confirm('Switching fights clears the plan for this one. Export it first if you want to keep it. Continue?')) {
				syncFightBar();
				return;
			}
			var idx = parseInt(sel.value, 10);
			if (typeof selectTrainer === 'function') {
				window.CURRENT_TRAINER = null;
				selectTrainer(idx);
			}
			resetTree();
		});
	}

	function currentTrainer() {
		return trainerByName[trainerOf($('input.opposing').val())] || null;
	}

	function syncFightBar() {
		var t = currentTrainer();
		var sel = el('nz-trainer');
		if (!t) return;
		if (sel.value !== String(t.index)) sel.value = String(t.index);
		var fmt = /double/i.test(t.name) ? 'Doubles' : 'Singles';
		el('nz-fight-meta').textContent = 'Lv cap ' + t.level + ' · ' + fmt + ' · ' + t.count + ' Pokémon';
		el('nz-foe-title').textContent = t.name;
		el('nz-wb-fight').textContent = t.name + ' · Lv cap ' + t.level;
	}

	/* ------------------------------------------------------------------ teams from the calc */

	function playerMonIds() {
		var team = Array.prototype.slice.call(document.querySelectorAll('#team-poke-list img'));
		var ids = team.map(function (img) { return img.dataset.id; });
		var cur = $('input.player').val();
		if (!ids.length) {
			ids = Array.prototype.slice.call(document.querySelectorAll('#box-poke-list img')).slice(0, 6).map(function (i) { return i.dataset.id; });
			if (cur && ids.indexOf(cur) < 0) ids = [cur].concat(ids.slice(0, 5));
		} else if (cur && ids.indexOf(cur) < 0 && ids.length < 6) {
			ids.unshift(cur);
		}
		return ids.filter(Boolean);
	}
	function foeMonIds() {
		return Array.prototype.slice.call(document.querySelectorAll('#trainer-pok-list-opposing img')).map(function (i) { return i.dataset.id; }).filter(Boolean);
	}
	function markCurrentMons() {
		var you = $('input.player').val();
		var foe = $('input.opposing').val();
		document.querySelectorAll('.trainer-pok, .opposite-pok').forEach(function (img) {
			img.classList.toggle('nz-current-mon', img.dataset.id === you || img.dataset.id === foe);
		});
	}

	/* ------------------------------------------------------------------ calc <-> state */

	var baseSig = {};
	function sigOf(p) {
		return [p.name, p.level, p.ability, p.nature, JSON.stringify(p.ivs), JSON.stringify(p.evs), JSON.stringify(p.species.baseStats),
			p.moves.map(function (m) { return m.name + m.bp + m.type + m.category + (m.hits || ''); }).join(',')].join('|');
	}
	// Pick up edits made in the calc panels (set, EVs, moves, field) so the engine uses them.
	function refreshFromCalc() {
		var changed = false;
		[['#p1', $('input.player').val()], ['#p2', $('input.opposing').val()]].forEach(function (pair) {
			var id = pair[1];
			if (!id) return;
			var p;
			try { p = createPokemon($(pair[0])); } catch (e) { return; }
			var sig = sigOf(p);
			if (baseSig[id] !== sig) {
				baseSig[id] = sig;
				E.setBase(id, p);
				changed = true;
			}
		});
		var f = createField();
		var fs = '';
		try { fs = JSON.stringify(f); } catch (e) { fs = String(Math.random()); }
		if (fs !== fieldSig) { fieldSig = fs; E.setField(f); changed = true; }
		if (changed) riskCache = {};
		return changed;
	}
	var fieldSig = '';

	function readPanel(sel, m) {
		var hp = parseInt($(sel + ' .current-hp').val(), 10);
		if (!isNaN(hp)) m.hp = Math.max(0, Math.min(m.maxHp, hp));
		var st = E.STATUS_CODE[$(sel + ' .status').val()];
		if (st !== undefined && st !== m.status) {
			m.status = st;
			if (st === 'tox') m.tox = Math.max(1, ~~$(sel + ' .toxic-counter').val());
			if (st === 'slp' && !m.slp) m.slp = 2;
		}
		E.STATS.forEach(function (k) {
			var v = parseInt($(sel + ' .' + E.DOM_STAT[k] + ' .boost').val(), 10);
			if (!isNaN(v)) m.boosts[k] = v;
		});
		var item = $(sel + ' .item').val();
		if (item !== undefined && item !== null) m.item = item;
	}
	// The planning state with whatever the user changed in the calc panels applied to the two active Pokemon.
	function withCalcEdits(state) {
		var s = E.cloneState(state);
		var y = s.you[s.ya], f = s.foe[s.fa];
		if (y && y.id === $('input.player').val() && y.hp > 0) readPanel('#p1', y);
		if (f && f.id === $('input.opposing').val() && f.hp > 0) readPanel('#p2', f);
		return s;
	}

	var loading = false;
	function setPanel(sel, m) {
		$(sel + ' .current-hp').val(Math.max(0, m.hp)).keyup();
		$(sel + ' .status').val(E.STATUS_NAME[m.status] || 'Healthy').change();
		if (m.status === 'tox') $(sel + ' .toxic-counter').val(m.tox || 1).change();
		E.STATS.forEach(function (k) { $(sel + ' .' + E.DOM_STAT[k] + ' .boost').val(m.boosts[k]).change(); });
		var $item = $(sel + ' .item');
		if ($item.val() !== (m.item || '')) $item.val(m.item || '').change();
	}
	function loadIntoCalc(state) {
		if (!state) return;
		loading = true;
		try {
			var y = state.you[state.ya], f = state.foe[state.fa];
			if (y && $('input.player').val() !== y.id) {
				topPokemonIcon(y.id, $('#p1mon')[0]);
				$('.player').val(y.id).change();
				$('.player .select2-chosen').text(y.id);
			}
			if (f && $('input.opposing').val() !== f.id) {
				topPokemonIcon(f.id, $('#p2mon')[0]);
				$('.opposing').val(f.id).change();
				$('.opposing .select2-chosen').text(f.id);
			}
			if (y) setPanel('#p1', y);
			if (f) setPanel('#p2', f);
		} finally {
			loading = false;
		}
		schedule();
	}

	/* ------------------------------------------------------------------ the plan tree */

	var tree = {root: null, nodes: {}, kids: {root: []}, order: [], tip: null, editing: null, nextId: 1, youIds: [], foeIds: []};

	function makeRoot() {
		var youIds = playerMonIds(), foeIds = foeMonIds();
		if (!youIds.length || !foeIds.length) return null;
		refreshFromCalc();
		var s = {
			you: youIds.map(E.newMon), foe: foeIds.map(E.newMon), turn: 1,
			ya: Math.max(0, youIds.indexOf($('input.player').val())), fa: Math.max(0, foeIds.indexOf($('input.opposing').val())),
			srYou: false, srFoe: false, win: false, needYou: false
		};
		tree.youIds = youIds;
		tree.foeIds = foeIds;
		return withCalcEdits(s);
	}
	function resetTree() {
		tree = {root: null, nodes: {}, kids: {root: []}, order: [], tip: null, editing: null, nextId: 1, youIds: [], foeIds: []};
		selection = {};
		lineResult = null;
		E.clearCaches();
		riskCache = {};
		schedule();
	}
	function kidsOf(id) { return tree.kids[id == null ? 'root' : id] || (tree.kids[id] = []); }
	function pathTo(id) {
		var p = [];
		while (id != null) { p.unshift(tree.nodes[id]); id = tree.nodes[id].parent; }
		return p;
	}
	function leafUnder(id) {
		var k = kidsOf(id);
		while (k.length) { id = k[0]; k = kidsOf(id); }
		return id;
	}
	function leaves() {
		var out = [];
		(function walk(id) {
			var k = kidsOf(id);
			if (!k.length && id != null) out.push(id);
			k.forEach(walk);
		})(null);
		return out;
	}
	function removeSubtree(id) {
		kidsOf(id).slice().forEach(removeSubtree);
		delete tree.kids[id];
		delete tree.nodes[id];
		tree.order = tree.order.filter(function (x) { return x !== id; });
	}
	function hasDeath(node) {
		return node.end.you.some(function (m, i) { return node.start.you[i].hp > 0 && m.hp <= 0; });
	}
	function deadOnPath(id) { return pathTo(id).some(hasDeath); }

	// State the planning card works from.
	function planBase() {
		if (tree.editing != null) return tree.nodes[tree.editing].start;
		if (tree.tip != null) return tree.nodes[tree.tip].end;
		if (!tree.root) tree.root = makeRoot();
		return tree.root;
	}

	/* ------------------------------------------------------------------ planning */

	var selection = {};   // {key, action, aiMi} for the current planning state
	var riskCache = {};
	var live = null;      // planning state with calc edits applied
	var aiOdds = [];

	function actionKey(a) { return a.type + ':' + (a.mi != null ? a.mi : a.to); }
	function riskOf(state, action, odds) {
		var k = E.stateKey(state) + '#' + actionKey(action);
		if (!riskCache[k]) {
			try { riskCache[k] = E.turnRisk(state, action, odds.length ? odds : [{mi: 0, p: 1}]); } catch (e) { console.error(e); riskCache[k] = {death: NaN, sources: {}, byMon: {}}; }
		}
		return riskCache[k];
	}
	function damageText(a, d, mi, isYou) {
		var r = E.rolls(a, d, mi, false, isYou);
		if (!r[15]) return '';
		return Math.round(r[0] / d.maxHp * 1000) / 10 + '–' + Math.round(r[15] / d.maxHp * 1000) / 10 + '%';
	}

	function renderPlanning() {
		var base = planBase();
		var box = el('nz-move-pills');
		if (!base) {
			live = null;
			box.innerHTML = '<span class="nz-muted">Load your team and pick a fight to start planning.</span>';
			el('nz-lock').disabled = true;
			return;
		}
		refreshFromCalc();
		live = withCalcEdits(base);
		var y = E.side(live, true), f = E.side(live, false);
		var key = E.stateKey(live);
		if (selection.key !== key) {
			var keepAction = selection.base === E.stateKey(base) ? selection.action : null;
			var keepAi = selection.base === E.stateKey(base) ? selection.aiMi : null;
			selection = {key: key, base: E.stateKey(base), action: keepAction, aiMi: keepAi};
		}
		var editing = tree.editing != null ? tree.nodes[tree.editing] : null;
		var turnNo = live.turn;

		el('nz-next').classList.toggle('nz-editing-next', !!editing);
		el('nz-branch').disabled = !editing;
		el('nz-plan-hint').innerHTML = editing
			? 'Editing turn ' + editing.start.turn + ': <b>Lock in</b> replaces it and drops the turns after it, <b>Branch</b> keeps both. <a href="#" id="nz-stop-edit">Back to the end of the line</a>'
			: 'Hover a turn for its risk breakdown · click it to load it into the calc';

		if (live.win) {
			el('nz-next-title').textContent = 'Fight won';
			el('nz-next-risk').textContent = '';
			el('nz-next-risk').className = 'nz-chip';
			el('nz-ai-label').textContent = 'Every opposing Pokémon has fainted.';
			el('nz-ai-move').innerHTML = '';
			el('nz-ai-move').hidden = true;
			el('nz-ai-also').textContent = '';
			el('nz-ko-next').textContent = '';
			box.innerHTML = '<span class="nz-muted">This line wins the fight. Click an earlier turn to try something else.</span>';
			el('nz-switch').parentNode.hidden = true;
			el('nz-lock').disabled = true;
			el('nz-turnrow-label').textContent = 'Done';
			return;
		}
		el('nz-ai-move').hidden = false;
		el('nz-lock').disabled = false;

		// Your Pokemon fainted: the only thing to do is send one in.
		if (!E.alive(y)) {
			var options = live.you.map(function (m, i) { return {m: m, i: i}; }).filter(function (o) { return E.alive(o.m); });
			if (!options.length) {
				el('nz-next-title').textContent = 'Fight lost';
				box.innerHTML = '<span class="nz-muted">Every Pokémon of yours has fainted on this line.</span>';
				el('nz-switch').parentNode.hidden = true;
				el('nz-lock').disabled = true;
				el('nz-ai-move').innerHTML = '';
				return;
			}
			if (!selection.action || selection.action.type !== 'replace') selection.action = {type: 'replace', to: options[0].i};
			el('nz-next-title').textContent = 'Turn ' + turnNo + ' · send someone in';
			el('nz-next-risk').textContent = '';
			el('nz-next-risk').className = 'nz-chip';
			el('nz-ai-label').textContent = E.speciesName(y.id) + ' fainted.';
			el('nz-ai-move').innerHTML = '';
			el('nz-ai-move').hidden = true;
			el('nz-ai-also').textContent = '';
			el('nz-ko-next').textContent = '';
			box.innerHTML = options.map(function (o) {
				return '<button type="button" class="nz-pill" data-to="' + o.i + '" aria-pressed="' + (selection.action.to === o.i) + '">' +
					'<img src="' + esc(sprite(E.speciesName(o.m.id))) + '" alt="" style="width:20px;height:20px">' + esc(E.speciesName(o.m.id)) +
					'<span class="nz-dmg">' + hpPct(o.m) + '% HP</span></button>';
			}).join('');
			el('nz-switch').parentNode.hidden = true;
			el('nz-you-icon').src = sprite(E.speciesName(y.id));
			el('nz-turnrow-label').textContent = 'Send in';
			el('nz-lock-label').textContent = 'Send in ' + E.speciesName(live.you[selection.action.to].id);
			return;
		}
		el('nz-switch').parentNode.hidden = false;

		// The opponent's move odds (AI doc scoring).
		try { aiOdds = E.aiMoveOdds(live); } catch (e) { console.error(e); aiOdds = []; }
		if (selection.aiMi == null || !aiOdds.some(function (o) { return o.mi === selection.aiMi; })) selection.aiMi = aiOdds.length ? aiOdds[0].mi : 0;
		var aiSel = el('nz-ai-move');
		aiSel.innerHTML = aiOdds.map(function (o) {
			return '<option value="' + o.mi + '"' + (o.mi === selection.aiMi ? ' selected' : '') + '>' + esc(o.name) + ' · ' + pct(o.p) + '</option>';
		}).join('');
		var top = aiOdds[0];
		el('nz-ai-label').textContent = E.speciesName(f.id) + (selection.aiMi === (top && top.mi) ? ' will most likely use' : ' uses (your pick)');
		el('nz-ai-also').textContent = aiOdds.length > 1 ? 'Also: ' + aiOdds.filter(function (o) { return o.mi !== selection.aiMi && o.p > 0; })
			.map(function (o) { return o.name + ' ' + pct(o.p); }).join(' · ') : '';
		if (el('nz-ai-also').textContent === 'Also: ') el('nz-ai-also').textContent = '';

		// Who the AI sends in if its Pokemon faints now (post-KO switch-in sheet).
		var hyp = E.cloneState(live);
		hyp.foe[hyp.fa].hp = 0;
		var nextFoe = E.chooseSwitchIn(hyp);
		el('nz-ko-next').textContent = nextFoe < 0 ? 'If you KO it: that was the last one' : 'If you KO it: ' + E.speciesName(live.foe[nextFoe].id) + ' comes in';
		el('nz-ko-next').title = nextFoe < 0 ? '' : 'Post-KO switch-in scores: ' + E.switchScores(hyp).filter(function (x) { return x.score != null; })
			.map(function (x) { return E.speciesName(x.id) + ' ' + (x.score > 0 ? '+' : '') + x.score; }).join(', ');

		// Your options.
		var moves = E.moveList(y);
		if (!selection.action || selection.action.type === 'replace' ||
			(selection.action.type === 'move' && !moves.some(function (m) { return m.i === selection.action.mi; })) ||
			(selection.action.type === 'switch' && (!E.alive(live.you[selection.action.to]) || selection.action.to === live.ya))) {
			var checked = 0;
			for (var i = 1; i <= 4; i++) { var r = el('resultMoveL' + i); if (r && r.checked) checked = i - 1; }
			selection.action = {type: 'move', mi: moves.some(function (m) { return m.i === checked; }) ? checked : (moves[0] ? moves[0].i : 0)};
		}
		box.innerHTML = moves.map(function (m) {
			var risk = riskOf(live, {type: 'move', mi: m.i}, aiOdds);
			var dmg = E.rolls(y, f, m.i, false, true)[15] ? damageText(y, f, m.i, true) : 'status';
			var on = selection.action.type === 'move' && selection.action.mi === m.i;
			return '<button type="button" class="nz-pill" data-mi="' + m.i + '" aria-pressed="' + on + '">' + esc(m.name) +
				'<span class="nz-dmg">' + esc(dmg) + '</span>' +
				'<span class="nz-chip ' + riskClass(risk.death) + '" title="Chance one of your Pokémon faints this turn">' + pct(risk.death) + '</span></button>';
		}).join('');
		var sw = el('nz-switch');
		sw.innerHTML = '<option value="">Stay in</option>' + live.you.map(function (m, i) {
			if (i === live.ya || !E.alive(m)) return '';
			var risk = riskOf(live, {type: 'switch', to: i}, aiOdds);
			return '<option value="' + i + '"' + (selection.action.type === 'switch' && selection.action.to === i ? ' selected' : '') + '>' +
				esc(E.speciesName(m.id)) + ' · ' + hpPct(m) + '% HP · risk ' + pct(risk.death) + '</option>';
		}).join('');

		var cur = riskOf(live, selection.action, aiOdds);
		el('nz-next-risk').textContent = pct(cur.death);
		el('nz-next-risk').className = 'nz-chip ' + riskClass(cur.death);
		el('nz-next-risk').title = 'Chance one of your Pokémon faints this turn with the play selected below';
		el('nz-you-icon').src = sprite(E.speciesName(y.id));
		el('nz-you-icon').alt = E.speciesName(y.id);
		el('nz-turnrow-label').textContent = E.speciesName(y.id) + ' · Turn ' + turnNo;
		el('nz-next-title').textContent = 'Turn ' + turnNo + (editing ? ' · editing' : ' · planning');
		el('nz-lock-label').textContent = (editing ? 'Replace turn ' : 'Lock in turn ') + turnNo;
	}

	function describe(node) {
		var s = node.start, e = node.end, a = node.action;
		var y0 = s.you[s.ya], f0 = s.foe[s.fa];
		var yours = a.type === 'move' ? E.moveName(y0, a.mi) : a.type === 'switch' ? 'Swap to ' + E.speciesName(s.you[a.to].id) : 'Send in ' + E.speciesName(s.you[a.to].id);
		var theirs = a.type === 'replace' ? '' : E.moveName(f0, node.aiMi);
		var bits = [];
		var yAfter = e.you[a.type === 'move' ? s.ya : a.to];
		var fAfter = e.foe[s.fa];
		e.you.forEach(function (m, i) { if (s.you[i].hp > 0 && m.hp <= 0) bits.push(E.speciesName(m.id) + ' fainted'); });
		if (a.type !== 'replace') {
			if (fAfter.hp <= 0) {
				bits.push(E.speciesName(fAfter.id) + ' fainted');
				if (e.win) bits.push('fight won');
				else bits.push(E.speciesName(e.foe[e.fa].id) + ' in');
			} else {
				bits.push(E.speciesName(fAfter.id) + ' to ' + hpPct(fAfter) + '%');
			}
		}
		if (a.type !== 'move' && yAfter.hp > 0) bits.unshift(E.speciesName(yAfter.id) + ' at ' + hpPct(yAfter) + '%');
		return {moves: theirs ? yours + ' · ' + theirs : yours, result: bits.join(' · ')};
	}

	function lockIn(asBranch) {
		if (!live || live.win) return;
		var action = selection.action;
		if (!action) return;
		var start = E.cloneState(live);
		var aiMi = action.type === 'replace' ? null : selection.aiMi;
		var end, risk;
		try {
			end = action.type === 'replace' ? E.resolveTurn(start, action, [], true, false)[0].s : E.plannedTurn(start, action, aiMi);
			risk = action.type === 'replace' ? {death: 0, sources: {}, byMon: {}} : riskOf(start, action, aiOdds);
		} catch (err) {
			console.error(err);
			window.alert('Could not play this turn: ' + err.message);
			return;
		}
		if (action.type === 'replace') end.turn = start.turn;
		var node = {id: tree.nextId++, parent: null, start: start, action: action, aiMi: aiMi, aiOdds: aiOdds.slice(), end: end, risk: risk};
		if (tree.editing != null) {
			var old = tree.nodes[tree.editing];
			node.parent = old.parent;
			var sib = kidsOf(old.parent);
			if (asBranch) sib.push(node.id);
			else { sib.splice(sib.indexOf(old.id), 1, node.id); removeSubtree(old.id); }
		} else {
			node.parent = tree.tip;
			kidsOf(tree.tip).push(node.id);
		}
		tree.nodes[node.id] = node;
		tree.kids[node.id] = [];
		tree.order.push(node.id);
		tree.tip = node.id;
		tree.editing = null;
		selection = {};
		loadIntoCalc(end);
		renderTimeline();
		recomputeLine();
	}

	/* ------------------------------------------------------------------ timeline */

	var ARROW = '<svg class="nz-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"></path><path d="m13 6 6 6-6 6"></path></svg>';

	function hpRow(m) {
		var p = hpPct(m);
		return '<div class="nz-hprow"><img src="' + esc(sprite(E.speciesName(m.id))) + '" alt="' + esc(E.speciesName(m.id)) + '"><div class="nz-hp"><div style="width:' + p +
			'%;background:' + hpColor(p) + '"></div></div><span class="nz-hppct">' + p + '%</span></div>';
	}
	function turnCard(node, extraClass, style) {
		var d = describe(node);
		var s = node.start, e = node.end;
		var yi = node.action.type === 'move' ? s.ya : node.action.to;
		var risk = node.action.type === 'replace' ? '' : '<span class="nz-chip ' + riskClass(node.risk.death) + '">' + pct(node.risk.death) + '</span>';
		var cls = 'nz-turn ' + (extraClass || '') + (hasDeath(node) ? ' nz-dead' : '') + (tree.editing === node.id ? ' nz-editing' : '');
		var title = node.action.type === 'replace' ? 'Turn ' + s.turn + ' · switch-in' : 'Turn ' + s.turn;
		return '<div class="' + cls + '" tabindex="0" data-id="' + node.id + '"' + (style ? ' style="' + style + '"' : '') + '>' +
			'<div class="nz-turn-top"><span class="nz-turn-title">' + title + '</span>' + risk + '</div>' +
			hpRow(e.you[yi]) + hpRow(e.foe[s.fa]) +
			'<div class="nz-turn-moves" title="' + esc(d.moves) + '">' + esc(d.moves) + '</div>' +
			'<div class="nz-turn-result' + (e.foe[s.fa].hp <= 0 && !hasDeath(node) ? ' nz-ink-good' : '') + '" title="' + esc(d.result) + '">' + esc(d.result) + '</div></div>';
	}

	function renderTimeline() {
		var track = el('nz-timeline');
		var next = el('nz-next');
		track.querySelectorAll('.nz-turn-cell, .nz-empty-track').forEach(function (c) { c.remove(); });
		var path = tree.tip != null ? pathTo(tree.tip) : [];
		if (!path.length) {
			var hint = document.createElement('div');
			hint.className = 'nz-empty-track nz-muted';
			hint.textContent = 'No turns yet. Pick your move below and lock it in. The opponent’s most likely reply is filled in for you.';
			track.insertBefore(hint, next);
		}
		path.forEach(function (node) {
			var cell = document.createElement('div');
			cell.className = 'nz-turn-cell';
			cell.innerHTML = turnCard(node, '') + ARROW;
			track.insertBefore(cell, next);
		});
		renderLinePicker();
		if (tree.editing == null) track.scrollLeft = track.scrollWidth;
	}

	var TIP_COLORS = {'Crits': 'var(--nz-danger)', 'Damage rolls': 'var(--nz-warning)', 'AI choice': 'var(--nz-info)', 'Misses': 'var(--nz-muted)',
		'Secondary effects': '#c58cff', 'Speed ties': '#8cf0ff', 'Expected': 'var(--nz-danger)'};
	function showTip(card) {
		var node = tree.nodes[+card.dataset.id];
		if (!node) return;
		var tip = el('nz-tip');
		var r = node.risk;
		var rows = Object.keys(r.sources).map(function (k) { return [k, r.sources[k]]; }).sort(function (a, b) { return b[1] - a[1]; });
		var head = 'Turn ' + node.start.turn + ' · ' + pct(r.death) + ' death chance';
		var body;
		if (node.action.type === 'replace') {
			body = '<span class="nz-muted nz-small">A free switch-in after a faint. Nothing can happen to you on it.</span>';
		} else if (!rows.length) {
			body = '<span class="nz-muted nz-small">None of your Pokémon can faint this turn.</span>';
		} else {
			var top = rows[0];
			var dominant = top[0] === 'Expected' ? 'Expected KO' : top[1] / r.death > 0.5 ? 'Mostly ' + top[0].toLowerCase() : 'Mixed sources';
			head += '</span><span class="nz-chip ' + riskClass(r.death) + '">' + esc(dominant);
			body = rows.map(function (s) {
				var label = s[0] === 'Expected' ? 'Planned outcome' : s[0];
				return '<div class="nz-tip-row"><span>' + esc(label) + '</span><div class="nz-hp"><div style="width:' + Math.round(s[1] / r.death * 100) +
					'%;background:' + (TIP_COLORS[s[0]] || 'var(--nz-muted)') + '"></div></div><span>' + pct(s[1]) + '</span></div>';
			}).join('') + '<span class="nz-muted nz-small">Share of the death chance from each source. Faints that need two sources at once are split between them.</span>';
		}
		var aiLine = node.aiOdds && node.aiOdds.length ? '<span class="nz-muted nz-small">AI odds: ' + node.aiOdds.filter(function (o) { return o.p > 0; })
			.map(function (o) { return esc(o.name) + ' ' + pct(o.p); }).join(' · ') + '</span>' : '';
		tip.innerHTML = '<div class="nz-tip-head"><span>' + head + '</span></div>' + body + aiLine;
		var wrap = card.closest('.nz-track-wrap').getBoundingClientRect();
		var rect = card.getBoundingClientRect();
		var left = Math.max(0, Math.min(rect.left - wrap.left - 20, wrap.width - 320));
		tip.style.left = left + 'px';
		tip.style.top = (rect.bottom - wrap.top + 10) + 'px';
		tip.style.setProperty('--nz-tip-arrow', Math.max(12, Math.min(296, rect.left - wrap.left - left + rect.width / 2 - 6)) + 'px');
		tip.hidden = false;
	}

	function editNode(id) {
		var node = tree.nodes[id];
		if (!node) return;
		tree.editing = id;
		// keep the line that contains this turn
		if (pathTo(tree.tip).indexOf(node) < 0) tree.tip = leafUnder(id);
		selection = {base: E.stateKey(node.start), key: null, action: node.action, aiMi: node.aiMi};
		loadIntoCalc(node.start);
		selection.key = null;
		renderTimeline();
		schedule();
	}
	function stopEditing() {
		if (tree.editing == null) return;
		tree.editing = null;
		selection = {};
		loadIntoCalc(tree.tip != null ? tree.nodes[tree.tip].end : tree.root);
		renderTimeline();
	}

	/* ------------------------------------------------------------------ lines and line risk */

	function lineNames() {
		var names = {};
		leaves().forEach(function (id, i) { names[id] = i === 0 ? 'Main line' : 'Branch ' + String.fromCharCode(64 + i); });
		return names;
	}
	function renderLinePicker() {
		var sel = el('nz-line');
		var ls = leaves();
		var names = lineNames();
		if (!ls.length) { sel.innerHTML = '<option>Main line</option>'; sel.disabled = true; return; }
		sel.disabled = ls.length < 2;
		var tipLeaf = tree.tip != null ? leafUnder(tree.tip) : null;
		sel.innerHTML = ls.map(function (id) {
			return '<option value="' + id + '"' + (id === tipLeaf ? ' selected' : '') + '>' + esc(names[id]) + ' · ' + pathTo(id).length + (pathTo(id).length === 1 ? ' turn' : ' turns') + '</option>';
		}).join('');
	}

	var lineToken = null;
	var lineResult = null;
	var lineCache = {};
	function lineSteps(id) { return pathTo(id).map(function (n) { return {action: n.action}; }); }
	function lineSig(id) { return (tree.root ? E.stateKey(tree.root) : '') + '#' + pathTo(id).map(function (n) { return actionKey(n.action); }).join(','); }

	function recomputeLine() {
		if (lineToken) lineToken.cancelled = true;
		if (tree.tip == null || !tree.root) { lineResult = null; renderFightNumbers(); return; }
		var sig = lineSig(tree.tip);
		if (lineCache[sig]) { lineResult = lineCache[sig]; renderFightNumbers(); return; }
		lineResult = null;
		renderFightNumbers(true);
		lineToken = E.lineRisk(tree.root, lineSteps(tree.tip), function (res) {
			lineCache[sig] = res;
			lineResult = res;
			lineToken = null;
			renderFightNumbers();
		});
	}
	function renderFightNumbers(busy) {
		el('nz-calc-status').hidden = !busy;
		var loss = el('nz-loss'), any = el('nz-anydeath');
		var ids = tree.root ? tree.root.you.map(function (m) { return m.id; }) : playerMonIds();
		if (!lineResult) {
			loss.textContent = busy ? '…' : '–';
			any.textContent = busy ? '…' : '–';
			loss.className = any.className = 'nz-big';
			el('nz-death-chips').innerHTML = ids.length ? ids.slice(0, 6).map(function (id) {
				return '<span class="nz-chip"><img src="' + esc(sprite(speciesOf(id))) + '" alt="">' + esc(speciesOf(id)) + '<strong class="nz-muted">' + (busy ? '…' : '–') + '</strong></span>';
			}).join('') : '<span class="nz-muted nz-cap">Import your box to see each Pokémon’s death chance.</span>';
			return;
		}
		var r = lineResult;
		loss.textContent = pct(r.loss);
		loss.className = 'nz-big ' + (r.loss < 0.05 ? 'nz-ink-good' : r.loss < 0.15 ? '' : 'nz-ink-bad');
		loss.title = 'Chance you lose the fight if you follow this line, then keep attacking with your strongest move and send Pokémon in party order.' +
			(r.unfinished > 0.001 ? ' ' + pct(r.unfinished) + ' of outcomes were still undecided after 30 extra turns.' : '');
		any.textContent = pct(r.anyDeath);
		any.className = 'nz-big ' + (r.anyDeath < 0.05 ? 'nz-ink-good' : r.anyDeath < 0.15 ? '' : 'nz-ink-bad');
		any.title = 'Chance at least one of your Pokémon faints during the turns planned on this line.';
		el('nz-death-chips').innerHTML = ids.slice(0, 6).map(function (id) {
			var p = r.deathByMon[id] || 0;
			var ink = p < 0.05 ? 'nz-ink-good' : p < 0.15 ? '' : 'nz-ink-bad';
			return '<span class="nz-chip"><img src="' + esc(sprite(speciesOf(id))) + '" alt="">' + esc(speciesOf(id)) +
				'<strong class="' + ink + '"' + (ink ? '' : ' style="color:var(--nz-warning)"') + '>' + pct(p) + '</strong></span>';
		}).join('');
	}

	/* ------------------------------------------------------------------ whiteboard */

	var COL = 260, ROW = 240;
	function renderWhiteboard() {
		var ls = leaves();
		var names = lineNames();
		var tipLeaf = tree.tip != null ? leafUnder(tree.tip) : null;
		el('nz-wb-lines').innerHTML = '<p class="nz-ov">Lines</p>' + (ls.length ? ls.map(function (id) {
			var res = lineCache[lineSig(id)];
			var dead = deadOnPath(id);
			var meta = res ? 'Loss ' + pct(res.loss) : 'Calculating…';
			return '<button type="button" class="nz-wb-line" data-leaf="' + id + '" aria-pressed="' + (id === tipLeaf) + '"><span class="nz-dot" style="background:' +
				(dead ? 'var(--nz-danger)' : 'var(--nz-emerald)') + '"></span><span><b>' + esc(names[id]) + '</b><small>' + esc(meta) + '</small></span>' +
				(res ? '<span class="nz-chip ' + riskClass(res.anyDeath) + '">Any death ' + pct(res.anyDeath) + '</span>' : '') + '</button>';
		}).join('') : '<span class="nz-muted">No turns locked in yet.</span>');

		// layout: column = depth, row = order of leaves
		var pos = {}, row = 0;
		(function place(id, depth) {
			var k = kidsOf(id);
			if (id != null) pos[id] = {c: depth, r: row};
			if (!k.length) { if (id != null) row++; return; }
			k.forEach(function (c, i) { place(c, depth + 1); });
			if (id != null) pos[id].r = pos[k[0]].r;
		})(null, -1);
		var html = '';
		tree.order.forEach(function (id) {
			var n = tree.nodes[id], p = pos[id];
			if (!p || n.parent == null) return;
			var pp = pos[n.parent];
			var red = deadOnPath(id) ? ' nz-wire-dead' : '';
			var x0 = 40 + pp.c * COL + 200, y0 = 40 + pp.r * ROW + 69, x1 = 40 + p.c * COL, y1 = 40 + p.r * ROW + 69;
			if (y1 === y0) html += '<div class="nz-wire' + red + '" style="left:' + x0 + 'px;top:' + y0 + 'px;width:' + (x1 - x0) + 'px;height:2px"></div>';
			else {
				var mid = x0 + 30;
				html += '<div class="nz-wire' + red + '" style="left:' + mid + 'px;top:' + y0 + 'px;width:2px;height:' + (y1 - y0) + 'px"></div>';
				html += '<div class="nz-wire' + red + '" style="left:' + x0 + 'px;top:' + y0 + 'px;width:30px;height:2px"></div>';
				html += '<div class="nz-wire' + red + '" style="left:' + mid + 'px;top:' + y1 + 'px;width:' + (x1 - mid) + 'px;height:2px"></div>';
			}
		});
		tree.order.forEach(function (id) {
			var n = tree.nodes[id], p = pos[id];
			if (!p) return;
			var cls = 'nz-node' + (deadOnPath(id) ? ' nz-dead' : '') + (n.end.win ? ' nz-win' : '') + (id === tree.tip ? ' nz-node-tip' : '');
			html += turnCard(n, cls, 'left:' + (40 + p.c * COL) + 'px;top:' + (40 + p.r * ROW) + 'px');
		});
		el('nz-board-canvas').innerHTML = html || '<p class="nz-muted" style="position:absolute;left:40px;top:40px">Lock in a turn to start the tree.</p>';
		// fill in line numbers that are not cached yet, one at a time
		var missing = ls.filter(function (id) { return !lineCache[lineSig(id)]; });
		if (missing.length && !el('nz-wb').hidden && !wbToken) {
			var id0 = missing[0], sig = lineSig(id0);
			wbToken = E.lineRisk(tree.root, lineSteps(id0), function (res) {
				lineCache[sig] = res;
				wbToken = null;
				if (!el('nz-wb').hidden) renderWhiteboard();
			});
		}
	}
	var wbToken = null;

	function setupWhiteboard() {
		var wb = el('nz-wb');
		var board = el('nz-board');
		var canvas = el('nz-board-canvas');
		var pan = {x: 0, y: 0}, drag = null, moved = false;
		el('nz-open-wb').addEventListener('click', function () {
			wb.hidden = false;
			renderWhiteboard();
			document.body.style.overflow = 'hidden';
			el('nz-close-wb').focus();
		});
		function close() {
			wb.hidden = true;
			if (wbToken) { wbToken.cancelled = true; wbToken = null; }
			document.body.style.overflow = '';
			el('nz-open-wb').focus();
		}
		el('nz-close-wb').addEventListener('click', close);
		document.addEventListener('keydown', function (e) {
			if (e.key !== 'Escape') return;
			if (!wb.hidden) close();
			else if (tree.editing != null) stopEditing();
		});
		el('nz-wb-lines').addEventListener('click', function (e) {
			var b = e.target.closest('.nz-wb-line');
			if (!b) return;
			tree.tip = +b.dataset.leaf;
			tree.editing = null;
			selection = {};
			loadIntoCalc(tree.nodes[tree.tip].end);
			renderTimeline();
			recomputeLine();
			renderWhiteboard();
		});
		board.addEventListener('mousedown', function (e) {
			drag = {x: e.clientX - pan.x, y: e.clientY - pan.y};
			moved = false;
			board.classList.add('nz-dragging');
		});
		window.addEventListener('mousemove', function (e) {
			if (!drag) return;
			moved = true;
			pan.x = e.clientX - drag.x;
			pan.y = e.clientY - drag.y;
			canvas.style.transform = 'translate(' + pan.x + 'px,' + pan.y + 'px)';
		});
		window.addEventListener('mouseup', function (e) {
			var wasDrag = drag && moved && (Math.abs(e.clientX - pan.x - drag.x) > 0);
			drag = null;
			board.classList.remove('nz-dragging');
			if (wasDrag) return;
		});
		canvas.addEventListener('click', function (e) {
			if (moved) return;
			var c = e.target.closest('.nz-node');
			if (!c || !c.dataset.id) return;
			close();
			editNode(+c.dataset.id);
			recomputeLine();
		});
	}

	/* ------------------------------------------------------------------ export / import */

	function exportTree() {
		if (!tree.root || !tree.order.length) { window.alert('Lock in at least one turn before exporting.'); return; }
		var t = currentTrainer();
		var data = {
			app: 'nuzhub-risk', version: 1, fight: t ? t.name : '', trainerIndex: t ? t.index : null,
			root: tree.root, tip: tree.tip, nextId: tree.nextId,
			nodes: tree.order.map(function (id) {
				var n = tree.nodes[id];
				return {id: n.id, parent: n.parent, start: n.start, action: n.action, aiMi: n.aiMi, aiOdds: n.aiOdds, end: n.end, risk: n.risk};
			})
		};
		var blob = new Blob([JSON.stringify(data)], {type: 'application/json'});
		var a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'nuzhub-plan-' + (data.fight || 'fight').replace(/[^\w-]+/g, '_') + '.json';
		document.body.appendChild(a);
		a.click();
		setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
	}
	function importTree(file) {
		var reader = new FileReader();
		reader.onload = function () {
			var data;
			try { data = JSON.parse(reader.result); } catch (e) { window.alert('That file is not a saved plan.'); return; }
			if (!data || data.app !== 'nuzhub-risk' || !data.root) { window.alert('That file is not a saved plan.'); return; }
			var missing = data.root.you.concat(data.root.foe).map(function (m) { return m.id; }).filter(function (id) {
				var sp = speciesOf(id), set = id.slice(sp.length + 2, -1);
				return !(setdex[sp] && setdex[sp][set]);
			});
			if (missing.length) { window.alert('This plan uses sets the calc does not have: ' + missing.join(', ') + '. Import that box first.'); return; }
			if (data.trainerIndex != null && typeof selectTrainer === 'function') {
				window.CURRENT_TRAINER = null;
				selectTrainer(data.trainerIndex);
			}
			resetTree();
			tree.root = data.root;
			tree.nextId = data.nextId || 1;
			data.nodes.forEach(function (n) {
				tree.nodes[n.id] = n;
				tree.kids[n.id] = tree.kids[n.id] || [];
				kidsOf(n.parent).push(n.id);
				tree.order.push(n.id);
				tree.nextId = Math.max(tree.nextId, n.id + 1);
			});
			tree.tip = data.tip != null && tree.nodes[data.tip] ? data.tip : (tree.order.length ? leafUnder(null) : null);
			tree.youIds = data.root.you.map(function (m) { return m.id; });
			tree.foeIds = data.root.foe.map(function (m) { return m.id; });
			loadIntoCalc(tree.tip != null ? tree.nodes[tree.tip].end : tree.root);
			renderTimeline();
			recomputeLine();
		};
		reader.readAsText(file);
	}

	/* ------------------------------------------------------------------ wiring */

	var pending = false;
	function renderAll() {
		pending = false;
		if (loading) return;
		// Before the first turn, the starting point follows the calc (team, fight, active Pokemon).
		if (!tree.order.length) {
			var y = playerMonIds(), f = foeMonIds();
			if (!tree.root || y.join() !== tree.youIds.join() || f.join() !== tree.foeIds.join() ||
				tree.root.you[tree.root.ya].id !== $('input.player').val() || tree.root.foe[tree.root.fa].id !== $('input.opposing').val()) {
				tree.root = makeRoot();
				selection = {};
			}
		}
		try { renderPlanning(); } catch (e) { console.error(e); }
		markCurrentMons();
		syncFightBar();
		if (!lineResult && !lineToken) renderFightNumbers(false);
	}
	function schedule() {
		if (pending) return;
		pending = true;
		window.setTimeout(renderAll, 16);
	}

	function init() {
		buildTrainerList();
		renderTimeline();

		el('nz-move-pills').addEventListener('click', function (e) {
			var b = e.target.closest('.nz-pill');
			if (!b) return;
			if (b.dataset.to != null) {
				selection.action = {type: 'replace', to: +b.dataset.to};
			} else {
				selection.action = {type: 'move', mi: +b.dataset.mi};
				var radio = el('resultMoveL' + (+b.dataset.mi + 1));
				if (radio && !radio.disabled) radio.click();
			}
			schedule();
		});
		el('nz-ai-move').addEventListener('change', function () {
			selection.aiMi = +this.value;
			var radio = el('resultMoveR' + (+this.value + 1));
			if (radio && !radio.disabled) radio.click();
			schedule();
		});
		el('nz-switch').addEventListener('change', function () {
			if (this.value === '') selection.action = null;
			else selection.action = {type: 'switch', to: +this.value};
			schedule();
		});
		el('nz-lock').addEventListener('click', function () { lockIn(false); });
		el('nz-branch').addEventListener('click', function () { lockIn(true); });
		el('nz-reset').addEventListener('click', function () {
			if (tree.order.length && !window.confirm('Clear every planned turn and start again from what the calc shows now?')) return;
			resetTree();
			renderTimeline();
			recomputeLine();
		});
		el('nz-line').addEventListener('change', function () {
			var id = +this.value;
			if (!tree.nodes[id]) return;
			tree.tip = id;
			tree.editing = null;
			selection = {};
			loadIntoCalc(tree.nodes[id].end);
			renderTimeline();
			recomputeLine();
		});
		el('nz-plan-hint').addEventListener('click', function (e) {
			if (e.target.id === 'nz-stop-edit') { e.preventDefault(); stopEditing(); }
		});
		el('nz-export-tree').addEventListener('click', exportTree);
		el('nz-import-tree').addEventListener('click', function () { el('nz-tree-file').click(); });
		el('nz-tree-file').addEventListener('change', function () {
			if (this.files && this.files[0]) importTree(this.files[0]);
			this.value = '';
		});
		el('nz-import-box').addEventListener('click', function () {
			var box = document.querySelector('.import-team-text');
			if (box) {
				box.scrollIntoView({behavior: 'smooth', block: 'center'});
				box.focus();
			}
		});

		var track = el('nz-timeline');
		track.addEventListener('mouseover', function (e) {
			var c = e.target.closest('.nz-turn');
			if (c) showTip(c);
		});
		track.addEventListener('mouseout', function (e) {
			if (!e.relatedTarget || !e.relatedTarget.closest || !e.relatedTarget.closest('.nz-turn')) el('nz-tip').hidden = true;
		});
		track.addEventListener('focusin', function (e) {
			var c = e.target.closest('.nz-turn');
			if (c) showTip(c);
		});
		track.addEventListener('focusout', function () { el('nz-tip').hidden = true; });
		track.addEventListener('scroll', function () { el('nz-tip').hidden = true; });
		track.addEventListener('click', function (e) {
			var c = e.target.closest('.nz-turn');
			if (c && c.dataset.id) { editNode(+c.dataset.id); return; }
			if (e.target.closest('.nz-next') && tree.editing != null && !e.target.closest('select')) stopEditing();
		});
		track.addEventListener('keydown', function (e) {
			var c = e.target.closest('.nz-turn');
			if (c && c.dataset.id && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); editNode(+c.dataset.id); }
		});

		setupWhiteboard();

		// Re-render whenever the calc rewrites its panels, results or boxes.
		var observer = new MutationObserver(schedule);
		['.main-result-group', '#team-poke-list', '#box-poke-list', '#box-poke-list2', '#trainer-pok-list-opposing', '#p1mon', '#p2mon']
			.forEach(function (sel) {
				var node = document.querySelector(sel);
				if (node) observer.observe(node, {childList: true, subtree: true, characterData: true, attributes: true});
			});
		document.addEventListener('change', schedule, true);
		document.addEventListener('keyup', function (e) { if (e.target.closest && e.target.closest('.poke-info')) schedule(); }, true);
		schedule();
	}

	if (!$ || !E) return;
	$(function () { window.setTimeout(init, 0); });
})();
