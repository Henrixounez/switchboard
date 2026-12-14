/**
 * Slack status suggestions: hand-written packs plus a mad-libs generator for the startup-speak ones. Pure: a seed in, the same
 * list out, so "sb status 3" means the line the screen showed. Slack wants an emoji :shortcode: and at most 100 characters of text.
 */

export interface StatusItem {
  /** Slack emoji shortcode, without the colons ("rocket"). */
  code: string;
  /** The same emoji for a terminal. */
  glyph: string;
  text: string;
  /** Pack id. */
  pack: string;
  /** How long it usually lasts, in minutes; absent = until the end of the day. */
  minutes?: number;
}

export const STATUS_MAX = 100;

type Row = [code: string, glyph: string, text: string, minutes?: number];

function items(pack: string, rows: Row[]): StatusItem[] {
  return rows.map(([code, glyph, text, minutes]) => ({ code, glyph, text, pack, ...(minutes ? { minutes } : {}) }));
}

/** Slack's shortcode for every glyph used here, for `--emoji 🚀`. */
export const GLYPHS: Record<string, string> = {};

const VS16 = String.fromCharCode(0xfe0f);
/** Both spellings of a glyph (with and without the variation selector) find its shortcode. */
function addGlyph(glyph: string, code: string): void { GLYPHS[glyph] = code; GLYPHS[glyph.split(VS16).join('')] = code; }
const STARTUP = items('startup', [
  ['rocket', '🚀', 'Disrupting my own bandwidth'],
  ['brain', '🧠', 'Ideating next-gen paradigms'],
  ['chart_with_upwards_trend', '📈', 'Optimizing cross-functional synergies'],
  ['bulb', '💡', 'Double-clicking on deep work'],
  ['fire', '🔥', 'Scaling mission-critical deliverables'],
  ['globe_with_meridians', '🌐', 'Aligning on north-star metrics'],
  ['zap', '⚡', 'Hacking growth vectors (eating lunch)', 60],
  ['dart', '🎯', 'Pivoting to high-leverage outcomes'],
  ['hammer_and_wrench', '🛠️', 'Building the plane while flying it'],
  ['battery', '🔋', 'Recharging human capital (AFK)', 30],
  ['handshake', '🤝', 'Circling back to low-hanging fruit'],
  ['unicorn_face', '🦄', '10x-ing my personal velocity'],
  ['ocean', '🌊', 'Boiling the ocean, BRB', 20],
  ['bar_chart', '📊', 'Unlocking actionable insights'],
  ['muscle', '💪', 'Leveraging my core competencies'],
  ['handshake', '🤝', 'Driving stakeholder alignment'],
  ['dart', '🎯', 'Moving the needle'],
  ['inbox_tray', '📥', 'Operationalizing my inbox'],
  ['telescope', '🔭', 'Reframing the problem space'],
  ['repeat', '🔁', 'Closing the loop on closing the loop'],
  ['package', '📦', 'Unpacking the learnings'],
  ['world_map', '🗺️', 'Pressure-testing the roadmap'],
  ['mobile_phone_off', '📴', 'Taking this offline (literally)'],
  ['white_check_mark', '✅', 'Prioritizing my priorities'],
  ['scales', '⚖️', 'Right-sizing expectations'],
  ['building_construction', '🏗️', 'Building consensus'],
  ['triangular_flag_on_post', '🚩', 'Running it up the flagpole'],
  ['ocean', '🌊', 'Cascading the vision'],
  ['sparkles', '✨', 'Holding space for synergy'],
  ['electric_plug', '🔌', 'Pre-wiring the stakeholders'],
  ['test_tube', '🧪', 'Stress-testing assumptions'],
  ['mortar_board', '🎓', 'Upskilling (YouTube)'],
  ['fork_and_knife', '🍴', 'Maximizing shareholder lunch', 60],
  ['crystal_ball', '🔮', 'Crystallizing the vision'],
  ['zap', '⚡', 'Fast-tracking quick wins'],
  ['sleeping', '😴', 'Strategizing (nap)', 20],
  ['mega', '📣', 'Evangelizing best practices'],
  ['chart_with_upwards_trend', '📈', 'Optimizing for impact'],
  ['trophy', '🏆', 'Benchmarking against best-in-class'],
  ['gem', '💎', 'Value-engineering my afternoon'],
  ['airplane_arriving', '🛬', 'Landing the plane'],
  ['helicopter', '🚁', 'Taking the helicopter view'],
  ['mag', '🔍', 'Zooming out to zoom in'],
  ['fog', '🌫️', 'Leaning into the ambiguity'],
  ['parking', '🅿️', 'Parking it in the parking lot'],
  ['onion', '🧅', 'Peeling the onion'],
  ['busts_in_silhouette', '👥', 'Herding stakeholders (gently)'],
  ['game_die', '🎲', 'Doubling down on focus'],
  ['outbox_tray', '📤', 'Offboarding my inbox'],
  ['runner', '🏃', 'Maintaining momentum'],
  ['arrows_counterclockwise', '🔄', 'Reimagining the workflow'],
  ['card_index_dividers', '🗂️', 'Rebalancing my portfolio of tabs'],
  ['snail', '🐌', 'Disrupting the status quo (slowly)'],
  ['heart', '❤️', 'Winning hearts and minds'],
  ['straight_ruler', '📏', 'Level-setting expectations'],
  ['airplane', '✈️', 'Taking the 30,000-foot view'],
  ['popcorn', '🍿', 'Seeking alignment (and a snack)', 15],
  ['thought_balloon', '💭', 'Thought-leading (quietly)'],
  ['rocket', '🚀', 'Elevating the conversation'],
  ['moneybag', '💰', 'Compounding learnings'],
  ['brain', '🧠', 'Running a quick sanity check'],
  ['coffee', '☕', 'Onboarding my coffee', 10],
  ['sandwich', '🥪', 'Delivering value (sandwich)', 45],
  ['pencil2', '✏️', 'Whiteboarding the future'],
  ['sunrise', '🌅', 'Rolling out the Q1 narrative'],
  ['crown', '👑', 'Owning the outcome'],
  ['bulb', '💡', 'Ideating on the go'],
  ['key', '🔑', 'Unlocking synergies'],
  ['eyes', '👀', 'Keeping eyes on the pipeline'],
  ['hourglass', '⌛', 'Time-boxing the timeboxes'],
  ['seedling', '🌱', 'Growing the pipeline'],
  ['jigsaw', '🧩', 'Connecting the dots'],
  ['lock', '🔒', 'Protecting my deep work', 90],
  ['pushpin', '📌', 'Parking this for Q2'],
  ['envelope', '✉️', 'Circling back on circling back'],
  ['book', '📖', 'Reading the room'],
  ['fire', '🔥', 'Doubling down on deliverables'],
  ['unicorn_face', '🦄', 'Pre-revenue, post-lunch'],
]);

const FOOD = items('food', [
  ['fork_and_knife', '🍴', 'Lunch. Back in a bit (a long bit)', 60],
  ['coffee', '☕', 'Fourth coffee. Do not count', 10],
  ['sandwich', '🥪', 'Out hunting a decent sandwich. A noble quest', 45],
  ['pizza', '🍕', 'Pizza is a vegetable and I am at lunch', 60],
  ['green_salad', '🥗', 'Eating a salad. Fries are next', 45],
  ['ramen', '🍜', 'Slurping. Back soon', 45],
  ['croissant', '🥐', 'Croissant diplomacy', 20],
  ['tea', '🍵', 'Tea first, opinions later', 15],
  ['hamburger', '🍔', 'Burger. Do not talk to me', 45],
  ['taco', '🌮', 'Taco Tuesday (whatever day it is)', 45],
  ['burrito', '🌯', 'Wrapped in a burrito, unreachable', 45],
  ['sushi', '🍣', 'Sushi, soul and silence', 60],
  ['cookie', '🍪', 'Cookie meeting. Strictly one-on-one', 15],
  ['doughnut', '🍩', 'Donut disturb', 20],
  ['cake', '🍰', 'Someone brought cake. Back eventually', 20],
  ['ice_cream', '🍨', 'Ice cream, brain freeze, back in a minute', 15],
  ['avocado', '🥑', 'Avocado toast: millennial fuel', 30],
  ['baguette_bread', '🥖', 'Fetching the baguette like a local', 20],
  ['cheese_wedge', '🧀', 'Cheese is a personality. Back soon', 45],
  ['bacon', '🥓', 'Second breakfast. Obviously', 30],
  ['fries', '🍟', 'Fries before guys, lunch before emails', 45],
  ['hot_pepper', '🌶️', 'Too spicy to type', 30],
  ['popcorn', '🍿', 'Snack break. Agenda: snacks', 15],
  ['beer', '🍺', 'Out for a drink. After work, I swear', 90],
  ['spaghetti', '🍝', 'Carb-loading for the afternoon slump', 45],
  ['curry', '🍛', 'Curry break. Nobody speak', 45],
  ['egg', '🥚', 'Egg-stremely busy eating', 20],
  ['pancakes', '🥞', 'Pancakes, because it is that kind of day', 30],
  ['cut_of_meat', '🥩', 'Steak. Back when I can think again', 60],
  ['banana', '🍌', 'Banana for scale', 5],
  ['chocolate_bar', '🍫', 'Emergency chocolate', 10],
  ['bubble_tea', '🧋', 'Bubble tea run: tiny pearls, big joy', 30],
  ['stew', '🍲', 'Soup of the day, thoughts of the night', 45],
  ['dumpling', '🥟', 'Dumpling diplomacy', 45],
  ['apple', '🍎', 'An apple a day keeps the standup away', 10],
  ['milk_glass', '🥛', 'Milk break, like a toddler', 10],
]);

const FOCUS = items('focus', [
  ['headphones', '🎧', 'Headphones on, world off', 120],
  ['no_bell', '🔕', 'Heads down. Back with results or snacks', 90],
  ['brain', '🧠', 'In the zone. Approach with biscuits', 120],
  ['lock', '🔒', 'Locked in. Key swallowed', 90],
  ['hourglass_flowing_sand', '⏳', 'Focus block, answering after', 60],
  ['hear_no_evil', '🙉', 'Not hearing notifications, on purpose', 60],
  ['shushing_face', '🤫', 'Shh. Genius at work', 90],
  ['see_no_evil', '🙈', 'Not looking at Slack', 60],
  ['ninja', '🥷', 'Ninja mode: you will not see me', 120],
  ['candle', '🕯️', 'Monk mode until 15:00', 120],
  ['tomato', '🍅', 'Pomodoro in progress. The tomato is watching', 25],
  ['zipper_mouth_face', '🤐', 'Radio silence. Back soon with something shiny', 90],
  ['shield', '🛡️', 'Defending my calendar with my life', 120],
  ['mute', '🔇', 'Muted until further notice', 120],
  ['crossed_swords', '⚔️', 'Battling a hard problem. Back victorious (or not)', 120],
  ['mountain_snow', '🏔️', 'Summit push: no chat, no snacks', 120],
  ['sleeping', '😴', 'Thinking very hard (looks like a nap)', 20],
  ['bulb', '💡', 'Having an idea. Please wait', 30],
  ['alarm_clock', '⏰', 'Back at the top of the hour', 60],
  ['memo', '📝', 'Writing the thing nobody asked for (they will)', 90],
  ['books', '📚', 'Reading everything before doing anything', 60],
  ['desktop_computer', '🖥️', 'One window, one task, one very long stare', 90],
  ['dart', '🎯', 'One thing. Only one thing', 90],
  ['sunglasses', '😎', 'Too cool to answer right now', 60],
  ['fishing_pole_and_fish', '🎣', 'Gone fishing, in my head', 60],
  ['door', '🚪', 'Door closed, mentally', 60],
  ['black_nib', '✒️', 'Writing. Slack is a rumour', 90],
  ['stopwatch', '⏱️', 'Timeboxed: 45 minutes, then I surface', 45],
]);

const MEETING = items('meeting', [
  ['email', '📧', 'In a meeting that could have been an email', 45],
  ['date', '📅', 'In a meeting. Send help', 60],
  ['speech_balloon', '💬', 'On a call, will reply after', 45],
  ['busts_in_silhouette', '👥', 'Syncing, aligning, synergizing (mostly nodding)', 45],
  ['eyes', '👀', 'Looking engaged. Thinking about lunch', 60],
  ['telephone_receiver', '📞', 'On the phone, pacing around', 30],
  ['whale', '🐳', 'Presenting a deck about a deck', 60],
  ['video_camera', '📹', 'On camera, looking attentive', 60],
  ['microphone', '🎤', 'Presenting. Mic is on this time', 45],
  ['mute', '🔇', 'You are on mute (I am, probably)', 30],
  ['clipboard', '📋', 'Meeting about the meeting', 45],
  ['scroll', '📜', 'Reading a 40-slide deck, slowly', 45],
  ['handshake', '🤝', 'Negotiating the coffee order', 30],
  ['thinking_face', '🤔', 'Pretending to think in a meeting', 45],
  ['raised_hand', '✋', 'Hand up, waiting to speak, forgot why', 30],
  ['memo', '📝', 'Taking notes nobody will read', 45],
  ['alarm_clock', '⏰', 'Standup: 15 minutes, apparently', 15],
  ['face_with_rolling_eyes', '🙄', 'Third meeting in a row', 45],
  ['coffee', '☕', 'Coffee chat (a meeting with better lighting)', 30],
  ['hourglass', '⌛', 'Meeting overran. I am a hostage', 30],
  ['chart_with_downwards_trend', '📉', 'Explaining the dip (it is seasonal)', 45],
  ['calendar', '📆', 'Back-to-back until further notice', 120],
  ['hugging_face', '🤗', 'One-to-one: a hug disguised as feedback', 30],
  ['joy', '😂', 'Laughing at a joke I did not hear', 30],
  ['upside_down_face', '🙃', 'Meeting with no agenda. Vibes only', 45],
  ['sleeping', '😴', 'Eyes open, mind elsewhere', 45],
]);

const SHIP = items('ship', [
  ['steam_locomotive', '🚂', 'Riding the merge train. Tickets, please', 30],
  ['fire', '🔥', 'Fighting the pipeline. The pipeline is winning', 60],
  ['white_check_mark', '✅', 'Merged. Touching grass', 30],
  ['rocket', '🚀', 'Shipping it. What could possibly go wrong', 30],
  ['crossed_fingers', '🤞', 'Waiting on CI like it is a bus', 20],
  ['test_tube', '🧪', 'Fixing a test that is flaky out of spite', 60],
  ['mag', '🔍', 'Reviewing merge requests, gently', 45],
  ['package', '📦', 'Cutting a release. Wearing gloves', 60],
  ['vertical_traffic_light', '🚦', 'Waiting for the green light', 20],
  ['checkered_flag', '🏁', 'Crossing the finish line (slowly)', 20],
  ['tada', '🎉', 'It is live. Nobody breathe', 30],
  ['recycle', '♻️', 'Rebasing. Do not look', 20],
  ['eyes', '👀', 'Watching the dashboards like a nervous parent', 30],
  ['hourglass', '⌛', 'Pipeline at 78 percent. I am emotionally invested', 20],
  ['rotating_light', '🚨', 'On-call: please be kind', 120],
  ['bug', '🐛', 'A bug is winning. I am regrouping', 60],
  ['wrench', '🔧', 'Hotfixing. Calmly. Very calmly', 45],
  ['pray', '🙏', 'Deploying. Praying', 20],
  ['sparkles', '✨', 'Green on the first try. Do not jinx it', 20],
  ['stopwatch', '⏱️', 'Watching a progress bar like it owes me money', 15],
  ['dancer', '💃', 'Merge train, car 3, dancing', 20],
  ['bomb', '💣', 'Pushing the button. Eyes closed', 20],
  ['ship', '🚢', 'It ships when it ships', 60],
  ['airplane_departure', '🛫', 'Taking off to production', 30],
  ['seedling', '🌱', 'Planting a feature flag', 30],
  ['label', '🏷️', 'Tagging a release. Pinning a medal on it', 20],
  ['ambulance', '🚑', 'Hotfix in progress, sirens included', 45],
  ['fire_extinguisher', '🧯', 'Putting out a fire I lit myself', 45],
]);

const DEV = items('dev', [
  ['construction', '🚧', 'It works on my machine (it does not)', 60],
  ['sob', '😭', 'Resolving a conflict. The code kind. Mostly', 30],
  ['thinking_face', '🤔', 'Wondering why this ever worked', 45],
  ['scissors', '✂️', 'Deleting code, my favourite feature', 90],
  ['broom', '🧹', 'Tidying up the mess I made last week', 90],
  ['wastebasket', '🗑️', 'Deleting dead code. Joyfully', 45],
  ['lipstick', '💄', 'Making the button 2px wider since 9am', 45],
  ['rewind', '⏪', 'Reverting my own revert', 20],
  ['clipboard', '📋', 'Writing the ticket I should have written', 30],
  ['robot_face', '🤖', 'Asking the AI nicely', 60],
  ['dizzy_face', '😵', 'Reading code I wrote six months ago', 45],
  ['hammer', '🔨', 'Whacking a mole, bug edition', 60],
  ['mag_right', '🔎', 'Googling like a professional', 30],
  ['hot_face', '🥵', 'My laptop is on fire. So am I', 20],
  ['face_with_head_bandage', '🤕', 'Typing with my head in my hands', 30],
  ['ghost', '👻', 'Chasing a bug that only appears on Tuesdays', 60],
  ['computer', '💻', 'Staring at a screen with great purpose', 45],
  ['pencil2', '✏️', 'Naming things. The hard part', 45],
  ['zzz', '💤', 'Turning it off and on again', 10],
  ['jigsaw', '🧩', 'Forcing a square peg into a round hole', 60],
  ['floppy_disk', '💾', 'Saving. Obsessively', 20],
  ['inbox_tray', '📥', 'Triaging a list that never ends', 45],
  ['mailbox', '📫', 'Waiting for a review. Patiently. Sort of', 30],
  ['label', '🏷️', 'Renaming a thing. Again', 30],
  ['microscope', '🔬', 'Investigating. Do not poke', 60],
]);

const MONDAY = items('monday', [
  ['coffee', '☕', 'Monday. Loading…', 60],
  ['zzz', '💤', 'Still booting (it is Monday)', 60],
  ['sleepy', '😪', 'Not awake yet. Ask me after coffee', 90],
  ['weary', '😩', 'Monday, but with feelings', 90],
  ['sunrise', '🌅', 'Fresh week, fresh excuses', 120],
  ['calendar', '📆', 'Planning the week, ignoring the plan', 60],
  ['muscle', '💪', 'Monday motivation loading… 12 percent', 90],
  ['inbox_tray', '📥', 'Digging out of the weekend inbox', 60],
  ['tea', '🍵', 'Tea first, work second', 30],
  ['robot_face', '🤖', 'On autopilot until 10:00', 60],
  ['upside_down_face', '🙃', 'Monday: it is a state of mind', 60],
  ['pleading_face', '🥺', 'Please be gentle, it is Monday', 60],
]);

const AWAY = items('away', [
  ['walking', '🚶', 'Quick walk, back in 15', 15],
  ['bike', '🚲', 'Commuting. Soul arrives later', 30],
  ['runner', '🏃', 'Lunch run, back sweaty', 60],
  ['palm_tree', '🌴', 'Out of office. Out of mind'],
  ['house', '🏠', 'Working from home (the sofa counts)'],
  ['train2', '🚆', 'On a train, patchy signal and patchy ambition', 60],
  ['dog', '🐕', 'Walking the dog. He has meetings too', 20],
  ['sleeping', '😴', 'Offline. Async until tomorrow'],
  ['car', '🚗', 'In the car, not typing', 30],
  ['bus', '🚌', 'On the bus, reading Slack badly', 30],
  ['airplane', '✈️', 'In the air. Back when I land'],
  ['swimmer', '🏊', 'Pool break, brain on airplane mode', 60],
  ['tooth', '🦷', 'At the dentist. Send sympathy', 60],
  ['baby', '👶', 'Daycare run, the real startup', 45],
  ['school_satchel', '🎒', 'School run, back soon', 45],
  ['shopping_cart', '🛒', 'Groceries. Strategic ones', 45],
  ['wave', '👋', 'Back soon. Probably', 15],
  ['door', '🚪', 'Stepped out. My chair is still warm', 20],
  ['bed', '🛏️', 'Offline. Dreaming of fewer notifications'],
  ['herb', '🌿', 'Touching grass, back soon', 20],
  ['tent', '⛺', 'Somewhere with no signal. Bliss'],
  ['beach_with_umbrella', '🏖️', 'On holiday. Do not call. Seriously'],
  ['luggage', '🧳', 'Travelling. Pray for my luggage'],
  ['mailbox', '📫', 'At the post office. A queue was involved', 30],
  ['mountain_bicyclist', '🚵', 'Bike break, back with legs of jelly', 90],
  ['sunny', '☀️', 'Sun break, back with vitamin D', 30],
  ['umbrella', '☔', 'Waiting out the rain, politely', 30],
  ['stethoscope', '🩺', 'At the doctor, hopefully brief', 60],
  ['house_with_garden', '🏡', 'Home, offline. Back tomorrow'],
  ['cat', '🐱', 'Cat is on the keyboard. Back soon', 10],
]);

const FRIDAY = items('friday', [
  ['beers', '🍻', 'It is Friday: no deploys'],
  ['sunglasses', '😎', 'Friday mode: engaged'],
  ['tada', '🎉', 'Weekend loading…'],
  ['no_entry_sign', '🚫', 'Not touching prod on a Friday'],
  ['sparkles', '✨', 'Only tiny, safe changes today'],
  ['partying_face', '🥳', 'Friday afternoon: the code reviews itself'],
  ['cocktail', '🍸', 'Friday drinks, mentally'],
  ['clinking_glasses', '🥂', 'Cheers to not deploying today'],
  ['sunny', '☀️', 'Weekend forecast: zero tickets'],
  ['dancer', '💃', 'Dancing out of the sprint'],
  ['musical_note', '🎵', 'Friday playlist on'],
  ['airplane', '✈️', 'Mentally already away'],
  ['pizza', '🍕', 'Friday pizza, the real stand-up'],
  ['ice_cube', '🧊', 'Freezing prod until Monday'],
  ['crossed_fingers', '🤞', 'Please nobody page me'],
  ['eyes', '👀', 'Watching the clock, not the metrics'],
  ['battery', '🔋', 'Battery at 3 percent, weekend at 100'],
  ['ghost', '👻', 'Friday 17:00: I am a ghost'],
]);

const XMAS = items('xmas', [
  ['christmas_tree', '🎄', 'Christmas mode: ho ho hold on'],
  ['santa', '🎅', 'Checking the list twice (the backlog)'],
  ['snowflake', '❄️', 'Frozen. Both the feature set and me'],
  ['gift', '🎁', 'Unwrapping a merge request'],
  ['star2', '🌟', 'Release freeze, holiday edition'],
  ['bell', '🔔', 'Jingle all the way to the standup'],
  ['mrs_claus', '🤶', 'Delivering by midnight, as per SLA'],
  ['cookie', '🍪', 'Cookies for Santa, review for you', 20],
  ['milk_glass', '🥛', 'Milk and cookies break', 15],
  ['champagne', '🍾', 'Pre-celebrating the freeze'],
  ['scarf', '🧣', 'Cold office, warm heart, cold coffee'],
  ['cold_face', '🥶', 'Too cold to type'],
  ['evergreen_tree', '🌲', 'Branching like a Christmas tree'],
  ['candle', '🕯️', 'Quiet December: one candle, zero deploys'],
  ['fireworks', '🎆', 'New year, new backlog'],
  ['ribbon', '🎀', 'Wrapping up the year (badly)'],
  ['chestnut', '🌰', 'Roasting chestnuts, roasting the roadmap'],
  ['tangerine', '🍊', 'Clementines are my only KPI'],
  ['pray', '🙏', 'Grateful for this year. Mostly. Some of it'],
  ['sleeping', '😴', 'Holiday brain: loading, buffering, gone'],
]);

for (const it of [...STARTUP, ...FOOD, ...FOCUS, ...MEETING, ...SHIP, ...DEV, ...MONDAY, ...AWAY, ...FRIDAY, ...XMAS]) addGlyph(it.glyph, it.code);

export interface Pack { id: string; label: string; items: StatusItem[] }

const PACKS: Pack[] = [
  { id: 'startup', label: 'startup', items: STARTUP },
  { id: 'food', label: 'food', items: FOOD },
  { id: 'focus', label: 'focus', items: FOCUS },
  { id: 'meeting', label: 'meeting', items: MEETING },
  { id: 'ship', label: 'ship', items: SHIP },
  { id: 'dev', label: 'dev', items: DEV },
  { id: 'away', label: 'away', items: AWAY },
  { id: 'monday', label: 'monday', items: MONDAY },
  { id: 'friday', label: 'friday', items: FRIDAY },
  { id: 'xmas', label: 'xmas', items: XMAS },
];

/** How many lines every pack holds, the generator not counted. */
export function packSize(id: string): number {
  return PACKS.find((p) => p.id === id)?.items.length ?? 0;
}

/** Pure: the pack ids on offer on this day ("mix" first); monday only on a Monday, friday on a Friday, xmas from 1 December to 6 January. */
export function packIds(now: number): string[] {
  const d = new Date(now);
  const xmas = d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6);
  const here = (id: string) => (id === 'friday' ? d.getDay() === 5 : id === 'monday' ? d.getDay() === 1 : id === 'xmas' ? xmas : true);
  return ['mix', ...PACKS.filter((p) => here(p.id)).map((p) => p.id)];
}

export function packLabel(id: string): string {
  return id === 'mix' ? 'mix' : PACKS.find((p) => p.id === id)?.label ?? id;
}

/* ---------- the generator ---------- */

const VERBS = [
  'Optimizing', 'Leveraging', 'Aligning on', 'Driving', 'Scaling', 'Unlocking', 'Operationalizing', 'Streamlining', 'Prioritizing', 'Socializing',
  'Reframing', 'Elevating', 'Accelerating', 'Activating', 'Architecting', 'Benchmarking', 'Championing', 'Cascading', 'Consolidating', 'Delivering',
  'Enabling', 'Evangelizing', 'Fast-tracking', 'Future-proofing', 'Harmonizing', 'Incubating', 'Iterating on', 'Maximizing', 'Monetizing',
  'Orchestrating', 'Pressure-testing', 'Productizing', 'Right-sizing', 'Synergizing', 'Triaging', 'Pivoting to', 'Double-clicking on',
  'Circling back to', 'Moving the needle on', 'Disrupting', 'Ideating', 'Hacking', 'Stress-testing', 'Level-setting', 'Pre-wiring', 'Right-skilling',
];
const ADJECTIVES = [
  'next-gen', 'cross-functional', 'mission-critical', 'north-star', 'best-in-class', 'high-leverage', 'end-to-end', 'data-driven', 'customer-centric',
  'scalable', 'strategic', 'actionable', 'holistic', 'agile', 'value-added', 'world-class', 'outcome-driven', 'forward-looking', 'high-impact',
  'game-changing', 'frictionless', 'seamless', 'bleeding-edge', 'enterprise-grade', 'results-oriented', 'top-line', 'bottom-line', 'low-hanging',
  'future-ready', 'stakeholder-led',
];
const NOUNS = [
  'synergies', 'deliverables', 'paradigms', 'growth vectors', 'value chains', 'learnings', 'bandwidth', 'touchpoints', 'workflows', 'roadmaps',
  'quick wins', 'pain points', 'KPIs', 'OKRs', 'north stars', 'key takeaways', 'success metrics', 'action items', 'best practices',
  'core competencies', 'stakeholder buy-in', 'value propositions', 'strategic priorities', 'operating models', 'growth levers', 'customer journeys',
  'thought leadership', 'innovation pipelines', 'deep dives', 'guardrails', 'ecosystems', 'headwinds', 'alignment', 'momentum', 'runway', 'impact',
  'outcomes', 'insights', 'capabilities', 'use cases',
];
/** After "my" / "my own": the disrupting-my-own-bandwidth shape. */
const PERSONAL = [
  'bandwidth', 'velocity', 'calendar', 'inbox', 'runway', 'to-do list', 'core competencies', 'learning curve', 'deliverables', 'human capital',
  'work-life synergy', 'focus', 'OKRs', 'energy levels', 'output', 'cadence',
];
/** The honest part, in brackets: short. */
const TRUTHS = [
  'eating lunch', 'AFK', 'BRB', 'coffee', 'in a call', 'thinking', 'reading Slack', 'on mute', 'offline', 'napping', '5 min', 'on a walk', 'on hold',
  'ask me later', 'in my head', 'lunch', 'off-site',
];
const EMOJI = [
  ['rocket', '🚀'], ['brain', '🧠'], ['bulb', '💡'], ['fire', '🔥'], ['dart', '🎯'], ['zap', '⚡'], ['unicorn_face', '🦄'], ['chart_with_upwards_trend', '📈'],
  ['crystal_ball', '🔮'], ['ocean', '🌊'], ['globe_with_meridians', '🌐'], ['handshake', '🤝'], ['sparkles', '✨'], ['gem', '💎'], ['trophy', '🏆'],
  ['telescope', '🔭'], ['jigsaw', '🧩'], ['mega', '📣'], ['key', '🔑'], ['seedling', '🌱'], ['muscle', '💪'], ['bar_chart', '📊'], ['world_map', '🗺️'],
  ['scales', '⚖️'], ['white_check_mark', '✅'], ['package', '📦'], ['mag', '🔍'], ['runner', '🏃'],
] as const;
for (const [code, glyph] of EMOJI) addGlyph(glyph, code);

/** Seeded random in [0, 1): the same seed, the same sequence. */
export function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = (h ^= h >>> 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rnd: () => number, list: readonly T[]): T => list[Math.floor(rnd() * list.length)];

/** One made-up startup status: "<verb> <adjective> <noun> (<the truth>)", the bracket on about two thirds of them. Always within STATUS_MAX. */
/** Longest line the generator writes: short and punchy, like the hand-written ones. */
export const GENERATED_MAX = 48;

export function generateStartup(rnd: () => number): StatusItem {
  const [code, glyph] = pick(rnd, EMOJI);
  for (let tries = 0; ; tries++) {
    // "Optimizing cross-functional synergies", "Driving stakeholder buy-in", "Disrupting my own bandwidth"
    const shape = Math.floor(rnd() * 5);
    const core = shape <= 1 ? pick(rnd, VERBS) + ' ' + pick(rnd, ADJECTIVES) + ' ' + pick(rnd, NOUNS)
      : shape === 2 ? pick(rnd, VERBS) + ' ' + pick(rnd, NOUNS)
      : pick(rnd, VERBS) + (shape === 3 ? ' my own ' : ' my ') + pick(rnd, PERSONAL);
    const withTruth = rnd() < 0.3 ? core + ' (' + pick(rnd, TRUTHS) + ')' : core;
    const text = withTruth.length <= GENERATED_MAX ? withTruth : core;
    if (text.length <= GENERATED_MAX || tries > 12) return { code, glyph, text: text.slice(0, STATUS_MAX), pack: 'startup' };
  }
}

/** Pure: Fisher-Yates with a seeded generator; the input is not changed. */
export function shuffled<T>(list: readonly T[], rnd: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** "2026-12-14": the day a seed belongs to (local time). */
export function dayKey(now: number): string {
  const d = new Date(now);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * Pure: the suggestions of a pack for a day. "mix" is a blend: two made-up startup lines, one from the pasted startup list, then
 * one from each of the other packs in turn (the contextual ones, friday and christmas, first). `roll` is the "show me others" counter.
 */
export function suggest(pack: string, now: number, roll = 0): StatusItem[] {
  const rnd = rng(dayKey(now) + ':' + pack + ':' + roll);
  const ids = packIds(now);
  if (pack === 'mix') {
    const out: StatusItem[] = [generateStartup(rnd), generateStartup(rnd), shuffled(STARTUP, rnd)[0]];
    const others = PACKS.filter((p) => p.id !== 'startup' && ids.includes(p.id));
    const first = others.filter((p) => p.id === 'friday' || p.id === 'xmas');
    for (const p of [...first, ...shuffled(others.filter((q) => !first.includes(q)), rnd)]) out.push(shuffled(p.items, rnd)[0]);
    return out.slice(0, 9);
  }
  const p = PACKS.find((x) => x.id === pack);
  if (!p) return [];
  if (pack === 'startup') return [generateStartup(rnd), generateStartup(rnd), generateStartup(rnd), ...shuffled(p.items, rnd).slice(0, 6)];
  return shuffled(p.items, rnd).slice(0, 9);
}

/** Pure: a Slack shortcode from ":rocket:", "rocket" or the glyph itself; null when it is none of those. */
export function parseEmoji(s: string): string | null {
  const t = s.trim();
  const m = /^:?([a-z0-9_+\-']+):?$/i.exec(t);
  if (m) return m[1].toLowerCase();
  return GLYPHS[t] ?? null;
}

/** Pure: the glyph for a shortcode when we know one, else ":code:". */
export function glyphFor(code: string): string {
  for (const [g, c] of Object.entries(GLYPHS)) if (c === code) return g;
  return ':' + code + ':';
}
