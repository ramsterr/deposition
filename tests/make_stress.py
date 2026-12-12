"""Generate a two-session stress corpus: Harbour General Hospital nurse
deposition, ~100 Q&A turns per session, 10 planted cross-session conflicts
(8 real, 2 imprecision) plus consistent filler. Used to benchmark pipeline
latency and recall. Run once: python3 tests/make_stress.py
"""
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "corpus" / "stress"
OUT.mkdir(exist_ok=True)

HEADER_1 = """SUPERIOR COURT OF THE STATE OF HARBOURSIDE
COUNTY OF ASHPORT

IN RE: ESTATE OF MARGARET LUND
         Deposition of PRIYA NAIR, RN

Monday, May 12, 2025
HARBOUR GENERAL HOSPITAL - CONFERENCE ROOM B
"""

HEADER_2 = """SUPERIOR COURT OF THE STATE OF HARBOURSIDE
COUNTY OF ASHPORT

IN RE: ESTATE OF MARGARET LUND
         Deposition of PRIYA NAIR, RN (Session 2)

Wednesday, November 19, 2025
HARBOUR GENERAL HOSPITAL - CONFERENCE ROOM B
"""

FILLER = [
    ("Could you state your full name for the record?", "Priya Nair. P-R-I-Y-A, N-A-I-R."),
    ("And your current position?", "I am a registered nurse on the telemetry ward at Harbour General."),
    ("How long have you worked at Harbour General?", "I have been on staff there since I joined in March of 2015."),
    ("What are your typical duties on the night shift?", "I take vitals on a schedule, administer evening medications, chart observations, and respond to call bells."),
    ("Who supervises the night shift?", "The charge nurse that night was Rosa Delgado, and above her the nursing supervisor, Mr. Tanaka."),
    ("How many nurses were on the ward on a typical night?", "On the telemetry ward we usually ran three nurses and one aide."),
    ("Describe the ward layout.", "It is a rectangular floor with beds along both walls, a central station, and a supply room at the far end."),
    ("What monitors are used on the telemetry ward?", "Each bed is connected to a continuous cardiac monitor that feeds to the central station."),
    ("How are alarms handled?", "A soft chime for the bed, and a louder tone at the station. The assigned nurse responds and acknowledges at the station."),
    ("What is the protocol for a call bell?", "The patient presses the button, the tone sounds at the station, and the nearest nurse responds."),
    ("How is medication stored?", "The med cart is locked and kept at the central station; controlled substances are in a double-locked cabinet."),
    ("Who has keys to the controlled cabinet?", "The charge nurse and the pharmacy on the ground floor hold keys."),
    ("Describe your charting routine.", "I chart vitals, medications, and any events in the electronic record as they happen, or as soon as practical after."),
    ("What system does the hospital use for records?", "We use the MediTrack electronic record system."),
    ("Were you trained on MediTrack?", "Yes, we had a two-day training when it was installed, and refresher sessions each year."),
    ("How many patients were you personally assigned that night?", "I had six patients in my assignment, the beds on the north wall."),
    ("Who was the aide on duty?", "Marcus Webb was the aide that night, covering the whole floor."),
    ("What time does the night shift begin?", "The night shift runs from seven in the evening to seven in the morning."),
    ("Did you take report at the start of your shift?", "Yes, I took verbal report from the day nurse at the station at seven."),
    ("Was the ward busy that night?", "It was a fairly routine night, mostly stable patients, a few early admissions."),
    ("Describe a typical admission process.", "The patient arrives with paperwork from the emergency room, we verify the wristband, and settle them into the bed."),
    ("Were there any admissions that night?", "There were two, both from the emergency room, both stable."),
    ("Were there any discharges that night?", "None that I remember; discharges are handled by the day shift."),
    ("How do you handle a patient fall?", "We do not move the patient, we call the doctor, and we file an incident report within twenty-four hours."),
    ("Did any patient fall that night?", "Not on my watch and not that I heard about at all."),
    ("How are visitors handled at night?", "Visiting hours end at eight, and after that security checks the floors."),
    ("Were there any visitors after hours?", "One family stayed late in the lounge with the charge nurse's permission."),
    ("Describe your break routine.", "We stagger breaks; the aide covers the ward while the assigned nurse is off the floor."),
    ("How long are breaks?", "Two fifteen-minute breaks and one half-hour meal break per shift."),
    ("Where do nurses take meal breaks?", "The cafeteria on the ground floor, or the staff lounge one floor down."),
    ("What did you eat that night?", "I had soup and a sandwich from the vending machines in the lounge, I remember that."),
    ("Did you drink coffee that night?", "I had one cup at the start of the shift, no more."),
    ("How was the weather that night?", "It was raining hard when I walked in, and it kept up most of the night."),
    ("Did the hospital lose power at any point?", "No, the power was steady the whole shift."),
    ("Were there any equipment failures?", "One monitor at bed nine was showing a low battery warning, so we swapped it out."),
    ("How are supplies restocked?", "The aide counts them and puts in a request to central supply before dawn."),
    ("Did anything unusual happen in the supply room?", "Nothing at all, it was an ordinary night for supplies."),
    ("Describe the handover at the end of your shift.", "I gave verbal report to the day nurse, bed by bed, at the station."),
    ("Was there a fire drill that night?", "No drills at night; those are scheduled for daytime hours."),
    ("Did security make rounds?", "Yes, Mr. Okonkwo from security came through twice that I saw."),
    ("How are complaints from patients handled?", "We note them in the chart and tell the charge nurse; anything serious goes to the supervisor."),
    ("Were there complaints that night?", "One patient complained the room was cold, so we brought an extra blanket."),
    ("Who was the doctor on call that night?", "Dr. Okafor was the attending covering the ward."),
    ("How do you contact the on-call doctor?", "We page through the switchboard and log the time of the page."),
    ("Did you need to page anyone that night?", "I paged the doctor once about a rhythm change, and the paging itself went normally."),
    ("Describe the patient in bed four.", "An older gentleman recovering from a hip replacement, alert and pleasant."),
    ("Describe the patient in bed seven.", "A middle-aged woman on continuous monitoring after a fainting episode in the emergency room."),
    ("Were any patients on oxygen that night?", "Two patients had supplemental oxygen ordered, bed two and bed seven."),
    ("How is oxygen flow checked?", "We check the flow meter and the mask fit at each rounding."),
    ("How often do you round?", "Every hour on the hour for vitals, plus whenever a bell or alarm sounds."),
    ("Did any patient ask for a chaplain?", "No one asked me that night."),
    ("Was the ward ever short-staffed that night?", "No, we had our full complement the whole shift."),
    ("Did any patient refuse medication?", "One patient declined her sleeping pill, which I charted."),
    ("How do you chart a refusal?", "I note the refusal, the reason given, and notify the doctor by page if it is a critical med."),
    ("Was the kitchen on time with meals?", "The evening tray came late, around half past six, but the night snacks came on schedule."),
    ("Did you answer every call bell that night?", "As far as I can recall, yes, nothing went unanswered for long."),
    ("How is the ward cleaned?", "Housekeeping comes through twice a night, once early and once before dawn."),
    ("Were there any spills that night?", "A water pitcher spilled at bed nine; housekeeping mopped within a few minutes."),
    ("Describe your commute home.", "I took the 7:15 bus from the hospital stop, same as every morning."),
    ("How did you feel at the end of the shift?", "Tired, the way you expect after a night shift, but nothing out of the ordinary."),
    ("Did you speak with the family of any patient that night?", "Briefly, with a son who called the station asking for an update on his mother."),
    ("Did you document that call?", "Yes, I noted it in the chart with the time."),
    ("Were any tests ordered overnight?", "Morning bloodwork was ordered for most of the ward, drawn by the phlebotomist at five."),
    ("Did the phlebotomist arrive on time?", "Yes, right around five, and she started on the north wall first."),
    ("Were there any code events on other wards?", "I heard an overhead page for a code on another floor, but we were not involved."),
    ("How do overhead codes work?", "A switchboard announcement with the location, and the assigned team responds there."),
    ("Did you assist with any procedure that night?", "I helped the doctor with a suture repair at bed eleven, mostly handing supplies."),
    ("Was the suture cart stocked?", "It was, we did not need to send for anything."),
    ("How are death notifications handled on the ward?", "The doctor speaks with the family, and we provide a quiet room for them."),
    ("Were you involved in any death notification that night?", "No, thank goodness, nothing like that on our ward."),
    ("Did you review any advance directives that night?", "One patient's directive was updated in the chart by the day shift, and I read it at report."),
    ("How are psychiatric emergencies handled?", "We call the crisis team and clear the area; it did not come up that night."),
    ("Describe the ward's phone system.", "One line at the station, one cordless that the aide carries on rounds."),
    ("Did you make any personal calls that night?", "No personal calls during the shift, that is against policy."),
    ("Did you receive any personal calls?", "No, my family knows not to call during nights."),
    ("How do you handle a patient who wants to leave against advice?", "We call the doctor immediately and document everything; it did not happen that night."),
    ("Was the elevator working that night?", "Yes, both elevators were in service."),
    ("Did you notice anything wrong with the heating?", "The north wall rooms ran cold, as bed four's complaint showed, but nothing broke."),
    ("How do you track fluid intake?", "We tally everything on the intake sheet at the station and total it at dawn."),
    ("Did any patient need repositioning help?", "Several, over the course of the night, which the aide and I did together."),
    ("Were any isolation precautions in effect?", "Bed eleven was on contact precautions after the suture repair, gloves and gowns at the door."),
    ("How did the shift end?", "The day nurse arrived, I gave report, and I clocked out."),
]

CONFLICTS = {
    1: [
        ("Where were you for the majority of your shift?", "I was on the ward the entire night, at the station or in the rooms. I did not leave the floor at all."),
        ("Did you take your meal break in the cafeteria?", "No, I did not go down to the cafeteria. I ate at the station so I could keep an ear on the monitors."),
    ],
    2: [
        ("Did you check the patient's chart regularly?", "I checked Mrs. Lund's chart every hour, on the hour, all night. That was my routine and I followed it."),
        ("How often did you look at bed seven's monitor readings?", "I reviewed the monitor readings at the start of the shift and again around four in the morning. Twice in total was enough."),
    ],
    3: [
        ("What time did you go off duty?", "I went off duty at seven in the morning, right when the shift ended, and handed over in the hallway by the elevators."),
        ("Did you stay past the end of your shift?", "The day nurse was running late, so I stayed on the ward until she arrived at eight and did a full bedside handover, patient by patient."),
    ],
    4: [
        ("Was Mrs. Lund on oxygen all night?", "Yes, she was on continuous oxygen from the moment I came on shift until I handed over."),
        ("Did anything interrupt the patient's oxygen?", "I removed the oxygen mask around midnight so she could eat a snack, and put it back on a while later."),
    ],
    5: [
        ("When did you become a registered nurse?", "I have been a registered nurse since 2015, when I passed my boards right out of school."),
        ("Did you practice nursing before 2019?", "No. I was abroad with family between 2015 and 2018 and did not practice or hold a license here until my registration came through in 2019."),
    ],
    6: [
        ("How many patients were on the ward that night?", "There were maybe eight patients on the whole ward that night. It was a light census."),
        ("Was the ward fully occupied?", "The ward was full, sixteen patients, every bed occupied, which is why we were busy all night."),
    ],
    7: [
        ("What time did you give the evening medication?", "I gave the evening medications around nine, a little after my first round."),
        ("When exactly was the medication administered?", "I administered the nine o'clock medications at 9:05 p.m., according to the scan record."),
    ],
    8: [
        ("Did you sign any incident form that night?", "I never signed any incident form. I had nothing to do with that paperwork."),
        ("Did you complete any paperwork at the end of your shift?", "I signed the incident form about the monitor battery at the end of my shift, just before clocking out."),
    ],
    9: [
        ("When did Dr. Okafor arrive on the ward?", "Dr. Okafor was already on the ward before the code was called, doing evening rounds at the station."),
        ("How was Dr. Okafor contacted about the code?", "Dr. Okafor was paged with the rest of the team and arrived about ten minutes after the code began."),
    ],
    10: [
        ("How many staff responded to the code?", "Maybe a dozen staff responded to the code, from what I could see in the corridor."),
        ("Were many staff involved in the response?", "It felt like fifteen, maybe twenty staff were involved in the response when I looked out."),
    ],
}

FILLER_COUNT = 30        # keep the benchmark case decent-sized, not huge

# conflict number -> insert BEFORE this filler index (1-based), spread evenly
SPREAD = {k: (k * FILLER_COUNT) // 10 for k in range(1, 11)}
INSERT_1 = SPREAD
INSERT_2 = SPREAD


def build(session: int, inserts: dict, header: str) -> str:
    lines = [header, "", "EXAMINATION BY COUNSEL FOR THE ESTATE", ""]
    n = 1
    by_pos = {pos: k for k, pos in inserts.items()}
    for idx, (q, a) in enumerate(FILLER[:FILLER_COUNT], start=1):
        if idx in by_pos:
            k = by_pos.pop(idx)
            cq, ca = CONFLICTS[k][session - 1]
            lines.append(f"{n:<3}Q.  {cq}")
            lines.append(f"{n + 1:<3}A.  {ca}")
            lines.append("")
            n += 2
        lines.append(f"{n:<3}Q.  {q}")
        lines.append(f"{n + 1:<3}A.  {a}")
        lines.append("")
        n += 2
    return "\n".join(lines)


(OUT / "harbour-general-session-1.txt").write_text(build(1, INSERT_1, HEADER_1), encoding="utf-8")
(OUT / "harbour-general-session-2.txt").write_text(build(2, INSERT_2, HEADER_2), encoding="utf-8")
print("wrote", OUT / "harbour-general-session-1.txt")
print("wrote", OUT / "harbour-general-session-2.txt")
