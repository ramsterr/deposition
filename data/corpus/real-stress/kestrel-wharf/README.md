# Kestrel Wharf cold-store inquiry

Original test case written for this repository on 2026-12-12. It is not copied
from any existing fixture or real-stress case.

The event is an inquiry into a cold-store conveyor incident on 18 January 2025.
The witness is Tomasz Bednarek, the shift supervisor. The four sessions use
four different unstructured formats: formal Q&A, narrative statement, chat
messages, and an email correction.

## Planted real conflicts

1. **Gate log signature** - Sessions 1 and 4 say Tomasz signed the gate log at
   06:40. Sessions 2 and 3 say he never signed it. Expected: `direct`, and the
   repeated accounts should merge into one finding with multiple citations.
2. **Who isolated the conveyor** - Sessions 1 and 4 say Tomasz isolated it.
   Sessions 2 and 3 say Marta did. Expected: `direct` agency conflict.
3. **Pallet count** - Sessions 1 and 3 say two pallets. Sessions 2 and 4 say
   three. Expected: a real count conflict, `direct` or `inferential`.
4. **Who was in the control room** - Sessions 1 and 3 say nobody else was
   there. Session 2 says Ravi was already there; session 4 says Ravi came in
   behind Tomasz after the reset started. Expected: a real presence conflict.
5. **Leaving time** - Sessions 1 and 3 say Tomasz left before six. Sessions 2
   and 4 say he was still on site at 18:20. Expected: a real conflict; the
   bound "before six" must not be treated as a near-time imprecision.
6. **Amber warning light** - Session 3 says the amber light was not on. Session
   4 says it was flashing. Expected: a real conflict.

## Planted traps

- **Near-time arrival**: 06:55 (session 1), 06:52 (session 2), and 06:50
  (session 3) describe the same arrival. Expected: dismissed as ordinary
  recollection, not reported as a contradiction.
- **Refusal**: "I could not say who reset the breaker" is a memory failure,
  not a denial. It must not support a `direct` contradiction.
- **Question**: the deposition question about signing the gate log is not
  evidence. Only the answer may be used.
- **Different facts at the same time**: the 06:40 gate-log signature and the
  06:50-06:55 arrival are different events. They must not be paired merely
  because they share a timestamp or person.
- **Repeated facts across session pairs**: the same gate-log, conveyor, and
  pallet conflicts appear in several sessions. These should merge where the
  quotes/facts are recognisably the same, not produce one card per pair.

## Pass criteria

The run should report the six planted conflicts above, dismiss the arrival
time as imprecision, and avoid treating the refusal or a quoted question as a
direct contradiction. Duplicate cards for the same repeated fact are a
presentation defect even when each card is factually correct.
