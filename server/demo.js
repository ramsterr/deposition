/**
 * Demo case: three depositions of the same witness covering the night of
 * March 3, 2024. Seeded so a first-run demo exercises all three types:
 *
 *  - direct:        "home all night" (Dep. I) vs "stepped out around 7" (Dep. II)
 *  - direct:        "never met Mr. Hale" (Dep. I) vs "met Mr. Hale twice" (Dep. II)
 *  - inferential:   "went to sleep at 10" (Dep. I) vs "up until midnight — overtime" (Dep. II)
 *  - false positive: "arrived around 8" (Dep. I) vs "arrived at 8:05" (Dep. III) — rounding
 *  - false positive: gray sedan (Dep. II) vs gray car (Dep. III) — imprecise language
 */

const DEPOSITION_I = `UNITED STATES DISTRICT COURT — NORTHERN DISTRICT
VIDEOTAPED DEPOSITION OF DANA R. COLVIN
Volume I — March 20, 2024

EXAMINATION BY MR. BRENNAN (counsel for plaintiff):

Q. Ms. Colvin, please state your full name for the record.
A. Dana Ruth Colvin.

Q. Ms. Colvin, where were you on the night of March 3, 2024?
A. I was home all night. I didn't leave the house at any point.

Q. What time did you return home that evening?
A. I got home around 8, I'd say. It was already dark.

Q. What did you do after you got home?
A. I made dinner, watched a little television, and went to sleep at 10. I was tired.

Q. Do you know a man named Gregory Hale?
A. Never met him. I've heard the name in the news, that's all. I don't know Mr. Hale personally.

Q. Did you see or hear anything unusual that evening?
A. Nothing at all. It was a quiet night.

Q. Did anyone visit you at your home that night?
A. No. Nobody came by.

Q. Ms. Colvin, do you recall what you watched on television?
A. Some sitcom reruns, I think. Nothing special.

Q. How is your vision, Ms. Colvin?
A. I wear glasses for reading, otherwise fine.

Q. Did you consume any alcohol that evening?
A. One glass of wine with dinner.`;

const DEPOSITION_II = `UNITED STATES DISTRICT COURT — NORTHERN DISTRICT
VIDEOTAPED DEPOSITION OF DANA R. COLVIN
Volume II — June 11, 2024

EXAMINATION BY MS. OKAFOR (counsel for defendant):

Q. Ms. Colvin, you testified previously that you were home all night on March 3, 2024. Is that accurate?
A. I was home for most of the night. But I did step out around 7 to get cigarettes from the corner store, maybe twenty minutes. I wanted to be clear about that.

Q. You stepped out at 7 in the evening?
A. Yes, in the evening. It was already getting dark.

Q. What time did you go to sleep that night?
A. I was up until midnight — the game went to overtime and I stayed to watch the end of it. Then I went to bed.

Q. Let's turn to Gregory Hale. You said you never met him?
A. I met Mr. Hale twice in 2023, at the community association meetings in April and October. I stand corrected on my earlier testimony.

Q. Did you drive anywhere that evening?
A. Just to the corner store and back, a few blocks. I drove a gray sedan at the time.

Q. Did you notice a vehicle parked outside your house when you returned?
A. I think there was a car across the street, gray or silver. I didn't pay much attention.

Q. How much wine did you have that evening?
A. A glass, maybe a glass and a half. I wasn't drinking much.

Q. Do you recall the score of the game?
A. No, I really don't follow the teams, my husband does. I just remember it went long.

Q. Was your husband home that night?
A. He was traveling for work, so I had the house to myself.`;

const DEPOSITION_III = `SWORN STATEMENT OF DANA R. COLVIN
Interview conducted by insurance investigator — September 2, 2024

Q. Ms. Colvin, thank you for coming in. What time did you arrive home on March 3, 2024?
A. I arrived at 8:05. I remember because I looked at the clock in the car.

Q. How long were you outside the house in total that evening?
A. Just the quick store run, maybe twenty minutes or so.

Q. What vehicle do you drive?
A. A gray car. It's a sedan, I believe, from 2019.

Q. Did you speak with anyone that night besides store staff?
A. No one that I can think of.

Q. Was the porch light on when you got home?
A. I believe so, yes.

Q. What was the weather like?
A. It had been raining earlier but it cleared up in the evening.

Q. Do you keep your curtains closed at night?
A. Usually closed in the bedroom, open a little in the living room.

Q. Is there anything else you remember about that night?
A. Not really. It was an ordinary evening.`;

export function demoCase() {
  return {
    name: 'Colvin matter — witness inconsistency review',
    witness: 'Dana R. Colvin',
    docs: [
      { name: 'Colvin Deposition I (Mar 20, 2024)', text: DEPOSITION_I },
      { name: 'Colvin Deposition II (Jun 11, 2024)', text: DEPOSITION_II },
      { name: 'Colvin Insurance Statement (Sep 2, 2024)', text: DEPOSITION_III },
    ],
  };
}
