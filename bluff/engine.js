'use strict';
/*
 * Bluff (Cheat / I Doubt It) — authoritative game engine.
 * Pure logic, no UI, no network. Used identically by:
 *   - the browser client (single-player vs bots, and as a view renderer helper)
 *   - the Node multiplayer server (the ONLY authority in online games)
 *
 * RULESET (documented in README.md and the in-game How to Play):
 * - One standard 52-card deck, no jokers. 2-6 players. All cards are dealt.
 * - The FIRST TURN of a new game is dealt to a RANDOM seat (the deal also
 *   starts at a random seat). The room host has no first-move advantage.
 * - CLAIMS (exact cards): the actual cards played and the CLAIM are kept
 *   separate. A claim names one EXACT card (rank AND suit, e.g. 7♥) for
 *   every card played — "I am playing the 7 of Hearts". A challenge
 *   compares the ACTUAL cards against the CLAIMED cards as a set: the
 *   right rank in the wrong suit is still a bluff. Two modes, chosen per
 *   game (rules.declarationMode):
 *     - 'free' (default): any cards may be claimed on any play. You may
 *       play two Kings and claim they are the Q♥ and Q♦.
 *     - 'sequence': the first play of a round may claim any rank; each
 *       later play in the same round must claim only the previous claimed
 *       rank + 1 (wrapping K -> A). state.expectedRank holds the required
 *       rank, or null when any rank may be claimed.
 *   (applyPlay also accepts a bare rank number as shorthand and expands
 *   it to exact cards of that rank — used by older callers and tests.)
 * - On your turn you play 1-4 cards face down and claim what they are.
 * - CUSTOM OPENING RULE: the first play on an empty pile must contain at
 *   least TWO cards (2, 3 or 4) — unless the player holds only one card in
 *   total, in which case that single card may be played.
 * - After every play, each other player in turn order chooses CHECK
 *   (challenge), PASS, or — new — PLAY OVER: play 1-4 of their own cards
 *   onto the pile with their own claim, burying the previous play (only
 *   the latest play can ever be checked). Playing over is NOT allowed
 *   against a final play (pendingWin): that play must be checked or
 *   passed so the win can resolve. The first CHECK resolves immediately:
 *     - play was honest (actual cards exactly match the claimed cards):
 *       checker takes the whole pile.
 *     - play was a bluff (any card differs): the player who played takes
 *       the whole pile.
 *   The winner of a challenge leads the next round.
 * - ALL PASS — BURN OR ADD DECISION: if everyone passes a play of 1-3
 *   cards, control returns to the player who made the play (phase
 *   'decide'). They choose:
 *     - BURN PILE: the whole active pile moves to the burned zone (cards
 *       stay accounted for, never return to play), and the SAME player
 *       opens a fresh play on the empty pile (opening rule applies).
 *     - ADD MORE CARDS: the same player plays more cards onto the existing
 *       pile with a new declaration, starting a new response cycle.
 *   The decision is repeatable: after an ADD, another all-pass returns the
 *   decision to the same player again. Every ADD moves at least one card
 *   from a hand to the pile, so the cycle cannot loop without progress.
 * - FOUR-OF-A-KIND: a play whose CLAIM is four cards of one rank (which,
 *   claims being exact and distinct, means all four suits of that rank)
 *   triggers the same CHECK/PASS responses, with one extra outcome: if
 *   EVERYONE passes, the play is believed and the entire pile is BURNED
 *   automatically (the special reward — no decision needed); the
 *   four-player leads a new round. If someone CHECKs, normal challenge
 *   resolution applies (no burn). A 4-card play claiming mixed ranks is
 *   an ordinary play, not a four-of-a-kind.
 * - FINAL PLAY: a player who plays their last card(s) does NOT win until
 *   the play survives: all opponents PASS, or a CHECK fails (play honest).
 *   If a CHECK succeeds (bluff), they take the pile and the game continues.
 * - State machine: phases are 'play' -> 'respond' -> ('play' via challenge
 *   or four-burn | 'decide' via all-pass | 'over'), and 'decide' -> 'play'
 *   (burn or add). Every phase names exactly one actor: turn, responder,
 *   or decisionFor. No phase waits without an owner.
 * - Invariant: hands + pile + burned always contain exactly the 52 unique
 *   cards. assertConservation() verifies this.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BluffEngine = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {

  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SUITS = ['S', 'H', 'D', 'C']; // spades hearts diamonds clubs
  const SUIT_GLYPHS = { S: '♠', H: '♥', D: '♦', C: '♣' };

  function cardId(rank, suit) { return RANKS[rank] + SUITS[suit]; }
  function parseCard(id) {
    const suit = id.slice(-1);
    const rankLabel = id.slice(0, -1);
    return { id, rank: RANKS.indexOf(rankLabel), suit: SUITS.indexOf(suit) };
  }
  function createDeck() {
    const deck = [];
    for (let s = 0; s < 4; s++) for (let r = 0; r < 13; r++) deck.push(cardId(r, s));
    return deck;
  }
  const DECK_SET = new Set(createDeck());

  /* A claim names one EXACT card (rank + suit) per card played. Callers
   * may pass the claim array directly, or a bare rank number as shorthand
   * (older callers/tests), which expands to exact cards of that rank,
   * preferring the played cards themselves where they match. */
  function normalizeClaim(cardIds, claimOrRank) {
    if (Array.isArray(claimOrRank)) return claimOrRank.slice();
    const rank = claimOrRank;
    if (!Number.isInteger(rank) || rank < 0 || rank > 12)
      throw err('BAD_DECLARATION', 'Declare cards from A to K');
    const claim = [];
    const used = new Set();
    for (const c of cardIds) {
      if (parseCard(c).rank === rank) { claim.push(c); used.add(c); } else claim.push(null);
    }
    for (let i = 0; i < claim.length; i++) {
      if (claim[i]) continue;
      for (let s = 0; s < 4; s++) {
        const id = cardId(rank, s);
        if (!used.has(id)) { used.add(id); claim[i] = id; break; }
      }
    }
    return claim;
  }
  function validateClaim(claim, expectedLen) {
    if (!Array.isArray(claim) || claim.length !== expectedLen)
      throw err('BAD_CLAIM', 'Claim one exact card for each card you play');
    if (new Set(claim).size !== claim.length)
      throw err('BAD_CLAIM', 'The same exact card cannot be claimed twice');
    for (const c of claim)
      if (!DECK_SET.has(c)) throw err('BAD_CLAIM', 'Claimed card does not exist: ' + c);
    return true;
  }
  function claimRank(claim) { // the claim's rank when all claimed cards share one, else null
    if (!claim || !claim.length) return null;
    const r = parseCard(claim[0]).rank;
    return claim.every(c => parseCard(c).rank === r) ? r : null;
  }
  function sameCardSet(a, b) {
    if (a.length !== b.length) return false;
    const sa = a.slice().sort(), sb = b.slice().sort();
    return sa.every((c, i) => c === sb[i]);
  }
  function validateClaimForMode(state, claim) {
    if (state.rules && state.rules.declarationMode === 'sequence' &&
        state.expectedRank !== null && state.expectedRank !== undefined &&
        !claim.every(c => parseCard(c).rank === state.expectedRank))
      throw err('BAD_DECLARATION', 'This round you must claim ' + RANKS[state.expectedRank]);
    return claim;
  }
  // Deterministic RNG for tests; default RNG uses crypto where available.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function defaultRng() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const buf = new Uint32Array(1);
      return function () { crypto.getRandomValues(buf); return buf[0] / 4294967296; };
    }
    return Math.random;
  }
  function shuffle(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function err(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

  function newGame(playerDefs, opts) {
    opts = opts || {};
    if (!Array.isArray(playerDefs) || playerDefs.length < 2 || playerDefs.length > 6)
      throw err('BAD_PLAYER_COUNT', 'Bluff needs 2 to 6 players');
    const rng = opts.rng || defaultRng();
    const deck = shuffle(createDeck(), rng);
    const players = playerDefs.map((d, i) => ({
      idx: i,
      id: d.id || ('p' + i),
      name: d.name || ('Player ' + (i + 1)),
      isBot: !!d.isBot,
      difficulty: d.difficulty || 'medium',
      connected: true,
      hand: [],
    }));
    // Round-robin from a RANDOM starting seat: hand sizes stay within one
    // card of each other (52 = e.g. 18/17/17 for 3 players, 13 each for 4),
    // but the extra cards rotate fairly instead of always landing on seat 0.
    const dealStart = Math.floor(rng() * players.length);
    deck.forEach((c, i) => players[(dealStart + i) % players.length].hand.push(c));
    players.forEach(p => sortHand(p.hand));
    return {
      players,
      rules: { declarationMode: opts.declarationMode === 'sequence' ? 'sequence' : 'free' },
      pile: [],            // [{cards:[ids], by, claim:[ids], rank (uniform claim rank or null), count, four}]
      burned: [],
      phase: 'play',       // play | respond | decide | over
      turn: Math.floor(rng() * players.length), // first turn: a random seat, never fixed to the host/seat 0
      expectedRank: null,  // sequence mode: rank the next play must declare (null = any)
      lastPlay: null,      // reference into pile (top play)
      respondQueue: [],    // player indices still to respond, in order
      decisionFor: null,   // player idx who must choose burn/add (decide phase)
      pendingWin: null,    // player idx who emptied hand, awaiting survival
      winner: null,
      revealedCards: [],   // distinct card ids revealed by challenges (public knowledge)
      round: 1,
      log: [],             // public event log (reveals included, by design public)
      moveNo: 0,
    };
  }

  function sortHand(hand) {
    hand.sort((a, b) => {
      const ca = parseCard(a), cb = parseCard(b);
      return ca.rank - cb.rank || ca.suit - cb.suit;
    });
    return hand;
  }
  function pileSize(state) { return state.pile.reduce((n, p) => n + p.cards.length, 0); }
  function minPlayCount(state, playerIdx) {
    if (state.pile.length > 0) return 1;
    // Opening rule: at least 2, unless the player holds only 1 card total.
    return state.players[playerIdx].hand.length >= 2 ? 2 : 1;
  }

  function validatePlay(state, playerIdx, cardIds, claimOrRank) {
    if (state.phase !== 'play') throw err('WRONG_PHASE', 'Not a play phase');
    if (state.turn !== playerIdx) throw err('NOT_YOUR_TURN', 'It is not your turn');
    if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 4)
      throw err('BAD_COUNT', 'Play 1 to 4 cards');
    if (new Set(cardIds).size !== cardIds.length) throw err('DUPLICATE_CARD', 'Duplicate card in play');
    const hand = state.players[playerIdx].hand;
    for (const c of cardIds) if (!hand.includes(c)) throw err('CARD_NOT_IN_HAND', 'Card not in your hand: ' + c);
    const min = minPlayCount(state, playerIdx);
    if (cardIds.length < min)
      throw err('OPENING_MIN_TWO', 'Opening play on an empty pile needs at least ' + min + ' cards');
    const claim = normalizeClaim(cardIds, claimOrRank);
    validateClaim(claim, cardIds.length);
    return validateClaimForMode(state, claim);
  }

  function makePlay(state, playerIdx, cardIds, claim) {
    const play = {
      cards: cardIds.slice(),
      by: playerIdx,
      claim: claim.slice(), // CLAIMED exact cards — the actual cards stay in .cards
      rank: claimRank(claim),
      count: cardIds.length,
      four: cardIds.length === 4 && claimRank(claim) !== null,
    };
    state.pile.push(play);
    state.lastPlay = play;
    state.moveNo++;
    if (state.rules && state.rules.declarationMode === 'sequence')
      state.expectedRank = (parseCard(claim[0]).rank + 1) % 13;
    if (state.players[playerIdx].hand.length === 0) state.pendingWin = playerIdx;
    // Response phase: every other player, in turn order starting after the player.
    state.respondQueue = [];
    for (let k = 1; k < state.players.length; k++) {
      state.respondQueue.push((playerIdx + k) % state.players.length);
    }
    state.phase = 'respond';
    return play;
  }

  function applyPlay(state, playerIdx, cardIds, claimOrRank) {
    const claim = validatePlay(state, playerIdx, cardIds, claimOrRank);
    const p = state.players[playerIdx];
    p.hand = p.hand.filter(c => !cardIds.includes(c));
    state.decisionFor = null;
    const play = makePlay(state, playerIdx, cardIds, claim);
    logEvent(state, { type: 'play', by: playerIdx, count: play.count, rank: play.rank, claim: play.claim, four: play.four });
    return play;
  }

  /* PLAY OVER: during the response phase the current responder may play
   * their own cards onto the pile instead of passing or checking. The new
   * play buries the previous one (only the latest play can be checked)
   * and a fresh response cycle starts after the new player. Forbidden
   * against a final play: a pending win must be resolved by check/pass. */
  function validateOverPlay(state, playerIdx, cardIds, claimOrRank) {
    if (state.phase !== 'respond') throw err('WRONG_PHASE', 'Playing over is only possible right after a play');
    if (currentResponder(state) !== playerIdx) throw err('NOT_YOUR_RESPONSE', 'Wait for your response turn');
    if (state.pendingWin !== null && state.pendingWin !== undefined)
      throw err('FINAL_PLAY_PENDING', 'That was a final play — you must CHECK it or PASS; you cannot play over it');
    if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 4)
      throw err('BAD_COUNT', 'Play 1 to 4 cards');
    if (new Set(cardIds).size !== cardIds.length) throw err('DUPLICATE_CARD', 'Duplicate card in play');
    const hand = state.players[playerIdx].hand;
    for (const c of cardIds) if (!hand.includes(c)) throw err('CARD_NOT_IN_HAND', 'Card not in your hand: ' + c);
    const claim = normalizeClaim(cardIds, claimOrRank);
    validateClaim(claim, cardIds.length);
    return validateClaimForMode(state, claim);
  }

  function applyOverPlay(state, playerIdx, cardIds, claimOrRank) {
    const claim = validateOverPlay(state, playerIdx, cardIds, claimOrRank);
    const p = state.players[playerIdx];
    p.hand = p.hand.filter(c => !cardIds.includes(c));
    const play = makePlay(state, playerIdx, cardIds, claim);
    logEvent(state, { type: 'play', by: playerIdx, count: play.count, rank: play.rank, claim: play.claim, four: play.four, over: true });
    return play;
  }

  function currentResponder(state) {
    return state.phase === 'respond' && state.respondQueue.length ? state.respondQueue[0] : null;
  }

  function validateRespond(state, playerIdx, action) {
    if (state.phase !== 'respond') throw err('WRONG_PHASE', 'Not a response phase');
    if (currentResponder(state) !== playerIdx) throw err('NOT_YOUR_RESPONSE', 'Wait for your response turn');
    if (action !== 'pass' && action !== 'check') throw err('BAD_ACTION', 'Respond with pass or check');
    return true;
  }

  function applyRespond(state, playerIdx, action) {
    validateRespond(state, playerIdx, action);
    if (action === 'pass') {
      state.respondQueue.shift();
      logEvent(state, { type: 'pass', by: playerIdx });
      if (state.respondQueue.length === 0) resolveAllPass(state);
      return { resolved: state.phase !== 'respond' };
    }
    // CHECK: resolve the challenge immediately.
    return resolveChallenge(state, playerIdx);
  }

  function takePile(state, takerIdx) {
    const cards = [];
    for (const play of state.pile) cards.push(...play.cards);
    state.pile = [];
    state.lastPlay = null;
    state.players[takerIdx].hand.push(...cards);
    sortHand(state.players[takerIdx].hand);
    return cards.length;
  }

  function resolveChallenge(state, checkerIdx) {
    const play = state.lastPlay;
    // Honesty is judged on the ACTUAL cards against the CLAIMED exact
    // cards (rank AND suit). Plays recorded before exact claims existed
    // (rank only) fall back to the rank comparison.
    const honest = play.claim
      ? sameCardSet(play.cards, play.claim)
      : play.cards.every(c => parseCard(c).rank === play.rank);
    const revealed = play.cards.slice();
    if (!state.revealedCards) state.revealedCards = [];
    for (const c of revealed) if (!state.revealedCards.includes(c)) state.revealedCards.push(c);
    let winnerIdx;
    if (honest) {
      winnerIdx = play.by;
      takePile(state, checkerIdx);
    } else {
      winnerIdx = checkerIdx;
      takePile(state, play.by);
    }
    logEvent(state, {
      type: 'challenge', by: checkerIdx, against: play.by, honest,
      revealed, rank: play.rank, claim: play.claim ? play.claim.slice() : null, count: play.count,
    });
    state.respondQueue = [];
    // Final-play survival: honest final play wins even though checker took the pile.
    if (state.pendingWin === play.by && honest) {
      const f = finishGame(state, play.by, 'final-play-survived');
      return { resolved: true, honest, revealed, winner: f.winner };
    }
    state.pendingWin = null;
    startRound(state, winnerIdx);
    return { resolved: true, honest, revealed };
  }

  function resolveAllPass(state) {
    const play = state.lastPlay;
    if (state.pendingWin === play.by) return finishGame(state, play.by, 'final-play-survived');
    state.pendingWin = null;
    if (play.four) {
      // Believed four-of-a-kind: burn the whole pile, four-player leads.
      const burnedNow = [];
      for (const pl of state.pile) burnedNow.push(...pl.cards);
      state.burned.push(...burnedNow);
      state.pile = [];
      state.lastPlay = null;
      logEvent(state, { type: 'four-burn', by: play.by, burned: burnedNow.length });
      startRound(state, play.by);
      return { resolved: true, burned: burnedNow.length };
    }
    // Everyone passed: control returns to the player who made the play.
    // They now choose BURN PILE or ADD MORE CARDS (the 'decide' phase).
    state.phase = 'decide';
    state.decisionFor = play.by;
    state.turn = play.by;
    logEvent(state, { type: 'decide', by: play.by });
    return { resolved: true, decision: true };
  }

  function validateDecision(state, playerIdx, choice) {
    if (state.phase !== 'decide') throw err('WRONG_PHASE', 'No burn/add decision is pending');
    if (state.decisionFor !== playerIdx) throw err('NOT_YOUR_DECISION', 'It is not your decision');
    if (choice !== 'burn' && choice !== 'add') throw err('BAD_ACTION', 'Choose burn or add');
    return true;
  }

  function applyDecision(state, playerIdx, choice) {
    validateDecision(state, playerIdx, choice);
    state.decisionFor = null;
    state.moveNo++;
    if (choice === 'burn') {
      const burnedNow = [];
      for (const pl of state.pile) burnedNow.push(...pl.cards);
      state.burned.push(...burnedNow);
      state.pile = [];
      state.lastPlay = null;
      logEvent(state, { type: 'burn', by: playerIdx, burned: burnedNow.length });
      // Fresh play cycle for the SAME player; the pile is empty, so the
      // opening rule (minimum 2 cards) applies to their next play.
      startRound(state, playerIdx);
      return { resolved: true, burned: burnedNow.length };
    }
    // ADD: same player plays again onto the existing pile. The pile is
    // untouched; their upcoming play starts a new response cycle.
    state.phase = 'play';
    state.turn = playerIdx;
    logEvent(state, { type: 'add', by: playerIdx });
    return { resolved: true, add: true };
  }

  function startRound(state, leaderIdx) {
    state.round++;
    state.expectedRank = null; // new round: any rank may be declared first
    state.decisionFor = null;
    state.turn = leaderIdx;
    state.phase = 'play';
    logEvent(state, { type: 'round', leader: leaderIdx, round: state.round });
  }

  function finishGame(state, winnerIdx, reason) {
    state.phase = 'over';
    state.winner = winnerIdx;
    logEvent(state, { type: 'win', by: winnerIdx, reason });
    return { resolved: true, winner: winnerIdx };
  }

  function logEvent(state, ev) {
    ev.move = state.moveNo;
    state.log.push(ev);
    if (state.log.length > 200) state.log.splice(0, state.log.length - 200);
  }

  /* Identity-based card accounting. Every card is a unique id (rank+suit,
   * e.g. '7H'); this checks the ACTUAL identities in every location —
   * hands + active pile + burned + undealt (this game deals all 52, so
   * undealt is normally empty) — never just the visible counts. A state
   * with 52 cards but one duplicated and one missing FAILS here.
   * state.revealedCards is deliberately NOT a location: it is public
   * knowledge metadata about cards that live in a hand or the pile. */
  function validateCardIntegrity(state) {
    const counts = new Map();
    const invalid = [];
    const hands = {};
    let pile = 0, total = 0;
    const note = (id) => {
      counts.set(id, (counts.get(id) || 0) + 1);
      if (!DECK_SET.has(id)) invalid.push(id);
      total++;
    };
    state.players.forEach((p, i) => { hands[i] = p.hand.length; p.hand.forEach(note); });
    for (const play of state.pile) { play.cards.forEach(note); pile += play.cards.length; }
    const burned = state.burned ? state.burned.length : 0;
    if (state.burned) state.burned.forEach(note);
    const undealt = state.undealt ? state.undealt.length : 0;
    if (state.undealt) state.undealt.forEach(note);
    const duplicates = [], missing = [];
    for (const [id, n] of counts) if (n > 1) duplicates.push(id);
    for (const id of DECK_SET) if (!counts.has(id)) missing.push(id);
    const unique = counts.size;
    const ok = total === 52 && unique === 52 && duplicates.length === 0 && missing.length === 0 && invalid.length === 0;
    return { ok, total, unique, duplicates, missing, invalid, locations: { hands, pile, burned, undealt } };
  }

  function assertConservation(state) {
    const v = validateCardIntegrity(state);
    if (!v.ok) {
      throw err('CONSERVATION',
        'Card integrity failed: total=' + v.total + ' unique=' + v.unique +
        (v.duplicates.length ? ' duplicates=' + v.duplicates.join(',') : '') +
        (v.missing.length ? ' missing=' + v.missing.join(',') : '') +
        (v.invalid.length ? ' invalid=' + v.invalid.join(',') : ''));
    }
    return true;
  }

  // Personalised view: NEVER includes another player's hand contents.
  function publicView(state, forIdx) {
    return {
      phase: state.phase,
      turn: state.turn,
      expectedRank: state.expectedRank === undefined ? null : state.expectedRank,
      decisionFor: state.decisionFor,
      declarationMode: state.rules ? state.rules.declarationMode : 'free',
      round: state.round,
      moveNo: state.moveNo,
      winner: state.winner,
      pendingWin: state.pendingWin,
      pileSize: pileSize(state),
      pilePlays: state.pile.map(pl => ({ by: pl.by, count: pl.count, rank: pl.rank, claim: pl.claim ? pl.claim.slice() : null, four: pl.four })),
      burnedCount: state.burned.length,
      canOverPlay: state.phase === 'respond' && (state.pendingWin === null || state.pendingWin === undefined),
      responder: currentResponder(state),
      respondQueue: state.respondQueue.slice(),
      revealedCards: (state.revealedCards || []).slice(),
      lastPlay: state.lastPlay ? { by: state.lastPlay.by, count: state.lastPlay.count, rank: state.lastPlay.rank, claim: state.lastPlay.claim ? state.lastPlay.claim.slice() : null, four: state.lastPlay.four } : null,
      minPlay: state.phase === 'play' ? minPlayCount(state, state.turn) : null,
      players: state.players.map(p => ({
        idx: p.idx, name: p.name, isBot: p.isBot, connected: p.connected, difficulty: p.difficulty,
        count: p.hand.length, hand: p.idx === forIdx ? p.hand.slice() : undefined,
      })),
      log: state.log.slice(-30),
    };
  }

  /* ------------------------------ BOTS ------------------------------ */
  // Bots receive ONLY the public view (with their own hand) plus their
  // difficulty. They never see another player's cards. Revealed cards from
  // past challenges are public log information, which bots may count —
  // exactly like a human who pays attention.

  function seenRankCounts(view) {
    // Distinct publicly revealed cards only — the same card revealed twice
    // must not be counted twice.
    const seen = new Array(13).fill(0);
    for (const c of (view.revealedCards || [])) seen[parseCard(c).rank]++;
    return seen;
  }
  function myRankCounts(hand) {
    const counts = new Array(13).fill(0);
    for (const c of hand) counts[parseCard(c).rank]++;
    return counts;
  }

  /* Build an exact-card claim for a bot play of `cards` declared as
   * `declaredRank`: cards that really are that rank are claimed as
   * themselves; the rest are claimed as other suits of the declared rank
   * (always distinct — a deck holds one of each exact card). */
  function buildClaim(cards, declaredRank, rng) {
    const claim = [];
    const used = new Set();
    for (const c of cards) {
      if (parseCard(c).rank === declaredRank) { claim.push(c); used.add(c); } else claim.push(null);
    }
    const suits = shuffle([0, 1, 2, 3], rng || Math.random);
    for (let i = 0; i < claim.length; i++) {
      if (claim[i]) continue;
      for (const s of suits) {
        const id = cardId(declaredRank, s);
        if (!used.has(id)) { used.add(id); claim[i] = id; break; }
      }
    }
    return claim;
  }

  function botPlay(view, myIdx, rng) {
    rng = rng || Math.random;
    const me = view.players[myIdx];
    const hand = me.hand.slice();
    const diff = view.players[myIdx].difficulty || 'medium';
    const min = view.pileSize === 0 ? (hand.length >= 2 ? 2 : 1) : 1;
    // Which rank to build the play around: the forced sequence rank if the
    // rules demand one, otherwise the rank this bot holds most of.
    const counts = myRankCounts(hand);
    let forced = null;
    if ((view.declarationMode || 'free') === 'sequence' && view.expectedRank !== null && view.expectedRank !== undefined)
      forced = view.expectedRank;
    let rank = forced;
    if (rank === null) {
      rank = 0;
      for (let r = 1; r < 13; r++) if (counts[r] > counts[rank]) rank = r;
    }
    const honest = hand.filter(c => parseCard(c).rank === rank);
    const others = hand.filter(c => parseCard(c).rank !== rank);
    // Cards ranked by "least useful to keep": ranks far from the build rank.
    const junkFirst = others.slice().sort((a, b) => {
      const da = (parseCard(a).rank - rank + 13) % 13, db = (parseCard(b).rank - rank + 13) % 13;
      return db - da;
    });
    function honestPlay() {
      const n = honest.length;
      if (n < min) return null;
      if (diff === 'hard' || n <= 3 || rng() < 0.5) return honest.slice(0, Math.min(n, 4));
      return honest.slice(0, Math.max(min, n - 1));
    }
    function bluffPlay() {
      let n = min;
      if (diff !== 'easy' && rng() < 0.3) n = min + 1;
      n = Math.min(n, hand.length);
      // Hard dumps its least useful cards first; other levels pick randomly
      // so repeated bluffs are not perfectly predictable (or loop-prone).
      const pool = diff === 'hard' ? junkFirst.concat(honest) : shuffle(junkFirst.concat(honest), rng);
      return pool.slice(0, n);
    }
    function pick() {
      if (diff === 'easy') {
        if (honest.length >= min && rng() < 0.8) return honestPlay();
        if (honest.length > 0 && rng() < 0.5) return honest.slice(0, honest.length).concat(junkFirst).slice(0, Math.max(min, honest.length));
        return bluffPlay();
      }
      if (diff === 'medium') {
        // Going out honestly is always worth it; a small hand may also be
        // dumped whole as a going-out bluff attempt.
        if (honest.length === hand.length && honest.length >= min) return honest.slice(0, Math.min(4, honest.length));
        if (hand.length <= 4 && hand.length >= min && rng() < 0.45) return hand.slice();
        if (honest.length >= min && rng() < 0.75) return honestPlay();
        if (honest.length > 0 && honest.length < min) return honest.concat(junkFirst).slice(0, min);
        return bluffPlay();
      }
      // hard
      if (honest.length >= min) {
        // Play all four of a kind when holding them: burn reward or strong dump.
        if (honest.length === 4) return honest.slice();
        const hp = honestPlay();
        if (hp) return hp;
      }
      if (honest.length > 0) return honest.concat(junkFirst).slice(0, min);
      // Bluff: if we can empty our hand, do it; otherwise minimum cards.
      if (hand.length <= 4 && hand.length >= min) return junkFirst.slice(0, hand.length);
      return bluffPlay();
    }
    const cards = pick();
    // Declaration: forced in sequence mode. Otherwise, if the chosen cards
    // all share one rank, declare it honestly; else declare the build rank
    // (a bluff). Easy bots sometimes declare a random rank instead.
    let declared = forced !== null ? forced : rank;
    if (forced === null) {
      const ranks = cards.map(c => parseCard(c).rank);
      if (ranks.every(r => r === ranks[0])) declared = ranks[0];
      else if (diff === 'easy' && rng() < 0.25) declared = Math.floor(rng() * 13);
      else if (diff === 'hard') {
        // Declare the rank opponents can least disprove: the one with the
        // most copies not yet publicly revealed and not in this play.
        const seen = seenRankCounts(view);
        let best = declared, bestScore = -1;
        for (let r = 0; r < 13; r++) {
          const score = 4 - seen[r] - counts[r];
          if (score > bestScore) { bestScore = score; best = r; }
        }
        declared = best;
      }
    }
    return { cards, rank: declared, claim: buildClaim(cards, declared, rng) };
  }

  /* Bot choice to PLAY OVER the current play instead of passing/checking.
   * Returns a botPlay result, or null to fall back to pass/check. Kept
   * conservative (small piles only, modest rates) so piles still resolve
   * through challenges and burn/add decisions. */
  function botOverPlay(view, myIdx, rng) {
    rng = rng || Math.random;
    if (!view.canOverPlay || !view.lastPlay) return null;
    if (view.pileSize > 14) return null;
    const diff = view.players[myIdx].difficulty || 'medium';
    const chance = diff === 'easy' ? 0.12 : diff === 'hard' ? 0.30 : 0.20;
    if (rng() >= chance) return null;
    const bp = botPlay(view, myIdx, rng); // respond view has pileSize > 0, so the minimum is 1 card
    if (!bp || !bp.cards.length) return null;
    return bp;
  }

  // Bot choice in the burn/add decision phase. Heuristics only; both
  // choices are always legal here, so a bot can never get stuck.
  function botDecide(view, myIdx, rng) {
    rng = rng || Math.random;
    const diff = view.players[myIdx].difficulty || 'medium';
    const pile = view.pileSize;
    const hand = view.players[myIdx].hand.length;
    if (diff === 'easy') return rng() < 0.5 ? 'burn' : 'add';
    // Endgame: when few cards remain in circulation, burning is the only
    // choice that permanently shrinks the game. Without this, medium/hard
    // bots keep choosing 'add' under their push-on rules and a small pile
    // can circulate forever (pre-existing sequence-mode stalemate).
    const inPlay = 52 - (view.burnedCount || 0);
    if (inPlay <= 16 && rng() < 0.85) return 'burn';
    if (diff === 'medium') {
      if (pile >= 10) return 'burn';            // bank a big pile safely
      if (hand <= 3) return 'add';              // close to going out: push on
      return rng() < 0.65 ? 'add' : 'burn';
    }
    // hard: burn when the pile is worth banking or the hand reopens well
    // (holds a pair or better for the fresh min-2 opening); otherwise add.
    if (pile >= 7) return 'burn';
    const counts = myRankCounts(view.players[myIdx].hand);
    const bestPair = Math.max(...counts);
    if (bestPair >= 2 && rng() < 0.6) return 'burn';
    return 'add';
  }

  function botRespond(view, myIdx, rng) {
    rng = rng || Math.random;
    const diff = view.players[myIdx].difficulty || 'medium';
    const play = view.lastPlay;
    if (!play) return 'pass';
    const seen = seenRankCounts(view);
    const mine = myRankCounts(view.players[myIdx].hand);
    const myHand = view.players[myIdx].hand;
    // Exact-claim proof: the claim names specific cards (rank AND suit).
    // Any claimed card sitting in MY OWN hand proves the claim false on
    // the spot — the strongest signal in the game.
    if (play.claim && play.claim.some(c => myHand.includes(c))) return 'check';
    // Only MY OWN cards provably cannot be in the play. (Revealed cards went
    // back into someone's hand and can honestly be played again, so they are
    // a soft suspicion signal only, never proof.)
    let certainBluff = false;
    if (play.claim) {
      const perRank = {};
      for (const c of play.claim) { const r = parseCard(c).rank; perRank[r] = (perRank[r] || 0) + 1; }
      for (const r in perRank) if (perRank[r] > 4 - mine[r]) certainBluff = true;
    } else if (Number.isInteger(play.rank)) {
      certainBluff = play.count > 4 - mine[play.rank];
    }
    const isFinal = view.pendingWin === play.by;
    const pile = view.pileSize;

    if (certainBluff) return 'check';
    if (isFinal) {
      // Challenging a final play is usually right: if it was honest the
      // game simply continues with me holding the pile. But near-certain
      // checks from EVERY responder deadlock the endgame: when all players
      // hold exactly 2 mismatched cards, the min-2 opening rule forces a
      // bluffed final play that can then never survive. Human-like rates
      // (still check-leaning) let an occasional bluff slip through and win.
      if (diff === 'easy') return rng() < 0.45 ? 'check' : 'pass';
      if (diff === 'medium') return rng() < 0.65 ? 'check' : 'pass';
      return pile >= 20 && rng() < 0.45 ? 'pass' : (rng() < 0.8 ? 'check' : 'pass');
    }
    if (play.four) {
      // Four-of-a-kind claim: bold by nature. (If I hold even one of the
      // rank, certainBluff above already caught it.) A big pile makes a
      // wrong check expensive, so check less then.
      const bigPileFactor = pile >= 14 ? 0.5 : pile >= 8 ? 0.75 : 1;
      if (diff === 'easy') return rng() < 0.2 * bigPileFactor ? 'check' : 'pass';
      if (diff === 'medium') return rng() < 0.45 * bigPileFactor ? 'check' : 'pass';
      return rng() < 0.55 * bigPileFactor ? 'check' : 'pass';
    }
    // Ordinary play: humans mostly PASS ordinary plays; suspicion should be
    // driven by information, above all by how many of the declared rank the
    // responder personally holds (each one squeezes the claim). A flat high
    // base rate makes every one of 5 responders likely to check, which ends
    // every round on the first play and stalls the game.
    const playerCards = view.players[play.by].count;
    const claimRanks = play.claim ? play.claim.map(c => parseCard(c).rank)
      : (Number.isInteger(play.rank) ? [play.rank] : []);
    const squeeze = claimRanks.length ? Math.max(...claimRanks.map(r => mine[r])) : 0;
    let suspicion = 0.04 + play.count * 0.02 + squeeze * 0.10
      + (playerCards <= 2 ? 0.12 : 0) + (claimRanks.some(r => seen[r] >= 3) ? 0.08 : 0);
    if (diff === 'easy') suspicion *= 0.6;
    if (diff === 'hard') suspicion *= 1.4;
    // A big pile makes a wrong check expensive — this is what lets piles
    // (and rounds) grow in real games, and lets players actually shed cards.
    if (pile >= 20) suspicion *= 0.3;
    else if (pile >= 14) suspicion *= 0.45;
    else if (pile >= 8) suspicion *= 0.7;
    return rng() < Math.min(suspicion, 0.9) ? 'check' : 'pass';
  }

  return {
    RANKS, SUITS, SUIT_GLYPHS, cardId, parseCard, createDeck, shuffle, mulberry32,
    newGame, sortHand, pileSize, minPlayCount, validatePlay, applyPlay,
    validateOverPlay, applyOverPlay, normalizeClaim, claimRank,
    currentResponder, validateRespond, applyRespond, validateDecision, applyDecision,
    assertConservation, validateCardIntegrity, publicView,
    botPlay, botRespond, botDecide, botOverPlay,
  };
});
