# Bluff — final rules (confirmed by Abdullah, 2026-12-25)

## Deal
- One 52-card deck, no jokers. 3–8 players.
- All cards dealt. If they don't split evenly, the first players get 1 extra card each.

## A round
- Empty pile: the player must play 2–4 cards and claim one rank (e.g. "2 Queens").
  If they hold only 1 card in total, they may play that 1 card.
- Every later play in the round: 1–4 cards, same claimed rank.
- On your turn you do one of:
  - Daal do (Play): add 1–4 cards under the current claim.
  - Jhoota! (Check): turn over the LAST play only.
  - Jaane do (Pass).

## Check (Jhoota!)
| Result | Who takes the whole pile | Who starts the next round |
|---|---|---|
| Last play was a lie | The player who made it (their turn is cancelled) | The checker |
| Last play was true | The checker | The player who was checked |

### What gets shown on a check
- Only the cards of the LAST play are turned over. The rest of the pile is never shown;
  whoever takes the pile gets it face down (nobody learns those cards).
- The checked player chooses first (10 s):
  - Dikhao 👀 (Show): last play is turned over for everyone; result follows the table above.
  - Maan gaya 🙊 (Give up): cards are NOT shown, the checked player takes the pile as if caught lying,
    the checker starts the next round.
- Timer runs out: the game picks for them — true play is shown, a lie is taken back without showing.
  (Same rule for bots, so no information leaks.)

## Everyone passed
- When the turn comes back to the player who made the last play, they get only 2 options (no pass):
  - Jala do (Burn): pile leaves the game, same player starts a new round (2–4 cards).
  - Aur daal do (Add): add more cards, round continues.

## Winning
- Playing your last card does not win at once. Others can still press Jhoota!
  - Caught lying: take the pile, game goes on.
  - Nobody catches it (all pass, or the check fails): you win.

## Anti-stuck
- Turn timer (online): 30 s, then auto-pass (or auto-burn when pass is not allowed).
- A player who disconnects is replaced by a bot.
- Invariant: hands + pile + burned = exactly 52 unique cards, checked after every move.

## Cards on screen
- Online: your own cards always visible; they shrink when it is not your turn.
- Pass-and-play on one phone: cards hide after each turn, "Phone X ko do" screen.

## UI words (Roman Urdu / English toggle)
- Jhoota! (Check) · Daal do (Play) · Jaane do (Pass) · Jala do (Burn) · Beech ke patte (Pile) · Daawa (Claim)
