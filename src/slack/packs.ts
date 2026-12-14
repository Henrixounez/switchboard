/**
 * Slack status suggestions: hand-written packs plus a generator for the startup-speak ones. Pure: a seed in, the same list out, so
 * "sb status 3" means the line on screen. Slack wants an emoji :shortcode: and at most 100 characters of text; ours stay under 48.
 * The register: deadpan corporate buzzwords, short, often applied to a mundane human activity ("Executing a midday nutrition pivot").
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

/** Every emoji the packs use, shortcode to glyph: the one place a pair is written, so a line can never carry a mismatched emoji. */
const E: Record<string, string> = {
  rocket: '🚀', brain: '🧠', chart_with_upwards_trend: '📈', bulb: '💡', fire: '🔥', globe_with_meridians: '🌐', zap: '⚡', dart: '🎯',
  hammer_and_wrench: '🛠️', bar_chart: '📊', jigsaw: '🧩', building_construction: '🏗️', telescope: '🔭', gear: '⚙️', gem: '💎', handshake: '🤝',
  speaking_head_in_silhouette: '🗣️', arrows_counterclockwise: '🔄', pushpin: '📌', mega: '📣', compass: '🧭', satellite: '📡', date: '📅',
  scales: '⚖️', bridge_at_night: '🌉', microphone: '🎤', inbox_tray: '📥', battery: '🔋', coffee: '☕', green_salad: '🥗', walking: '🚶',
  electric_plug: '🔌', sandwich: '🥪', herb: '🌿', sleeping: '😴', robot_face: '🤖', unicorn_face: '🦄', cloud: '☁️', chains: '⛓️', dna: '🧬',
  crystal_ball: '🔮', flying_saucer: '🛸', firecracker: '🧨', ocean: '🌊', magnet: '🧲', shield: '🛡️', test_tube: '🧪',
  chart_with_downwards_trend: '📉', trophy: '🏆', muscle: '💪', sparkles: '✨', moneybag: '💰', seedling: '🌱', key: '🔑', mag: '🔍', eyes: '👀',
  hourglass: '⌛', hourglass_flowing_sand: '⏳', headphones: '🎧', no_bell: '🔕', mute: '🔇', lock: '🔒', books: '📚', memo: '📝',
  desktop_computer: '🖥️', stopwatch: '⏱️', candle: '🕯️', black_nib: '✒️', pencil2: '✏️', crown: '👑', door: '🚪', alarm_clock: '⏰',
  zipper_mouth_face: '🤐', see_no_evil: '🙈', hear_no_evil: '🙉', tomato: '🍅', fishing_pole_and_fish: '🎣', busts_in_silhouette: '👥',
  clipboard: '📋', calendar: '📆', video_camera: '📹', telephone_receiver: '📞', email: '📧', speech_balloon: '💬', thinking_face: '🤔',
  raised_hand: '✋', scroll: '📜', hugging_face: '🤗', fork_and_knife: '🍴', pizza: '🍕', ramen: '🍜', croissant: '🥐', tea: '🍵', hamburger: '🍔',
  taco: '🌮', burrito: '🌯', sushi: '🍣', cookie: '🍪', doughnut: '🍩', cake: '🍰', ice_cream: '🍨', avocado: '🥑', baguette_bread: '🥖',
  cheese_wedge: '🧀', bacon: '🥓', fries: '🍟', popcorn: '🍿', spaghetti: '🍝', curry: '🍛', bubble_tea: '🧋', stew: '🍲', dumpling: '🥟',
  apple: '🍎', chocolate_bar: '🍫', banana: '🍌', beer: '🍺', cut_of_meat: '🥩', egg: '🥚', pancakes: '🥞', hot_pepper: '🌶️', milk_glass: '🥛',
  bike: '🚲', runner: '🏃', palm_tree: '🌴', house: '🏠', train2: '🚆', dog: '🐕', car: '🚗', bus: '🚌', airplane: '✈️', swimmer: '🏊',
  tooth: '🦷', baby: '👶', school_satchel: '🎒', shopping_cart: '🛒', wave: '👋', bed: '🛏️', tent: '⛺', beach_with_umbrella: '🏖️',
  luggage: '🧳', mailbox: '📫', mountain_bicyclist: '🚵', sunny: '☀️', umbrella: '☔', stethoscope: '🩺', house_with_garden: '🏡',
  steam_locomotive: '🚂', white_check_mark: '✅', crossed_fingers: '🤞', vertical_traffic_light: '🚦', checkered_flag: '🏁', tada: '🎉',
  recycle: '♻️', rotating_light: '🚨', bug: '🐛', wrench: '🔧', pray: '🙏', dancer: '💃', bomb: '💣', ship: '🚢', airplane_departure: '🛫',
  label: '🏷️', ambulance: '🚑', fire_extinguisher: '🧯', package: '📦', zzz: '💤', sleepy: '😪', weary: '😩', upside_down_face: '🙃',
  pleading_face: '🥺', beers: '🍻', sunglasses: '😎', no_entry_sign: '🚫', partying_face: '🥳', cocktail: '🍸', clinking_glasses: '🥂',
  musical_note: '🎵', ice_cube: '🧊', ghost: '👻', christmas_tree: '🎄', santa: '🎅', snowflake: '❄️', gift: '🎁', star2: '🌟', bell: '🔔',
  mrs_claus: '🤶', champagne: '🍾', scarf: '🧣', cold_face: '🥶', evergreen_tree: '🌲', fireworks: '🎆', ribbon: '🎀', chestnut: '🌰',
  tangerine: '🍊', world_map: '🗺️', mobile_phone_off: '📴', triangular_flag_on_post: '🚩', mortar_board: '🎓', airplane_arriving: '🛬',
  helicopter: '🚁', fog: '🌫️', parking: '🅿️', onion: '🧅', game_die: '🎲', outbox_tray: '📤', card_index_dividers: '🗂️', snail: '🐌',
  heart: '❤️', straight_ruler: '📏', thought_balloon: '💭', sunrise: '🌅', book: '📖', envelope: '✉️', repeat: '🔁',
};

/** Slack's shortcode for every glyph used here, for `--emoji 🚀`. */
export const GLYPHS: Record<string, string> = {};
const VS16 = String.fromCharCode(0xfe0f);
for (const [code, glyph] of Object.entries(E)) { GLYPHS[glyph] = code; GLYPHS[glyph.split(VS16).join('')] = code; }

type Row = [code: string, text: string, minutes?: number];

function items(pack: string, rows: Row[]): StatusItem[] {
  return rows.map(([code, text, minutes]) => {
    const glyph = E[code];
    if (!glyph) throw new Error('slack packs: no emoji for the shortcode "' + code + '"');
    return { code, glyph, text, pack, ...(minutes ? { minutes } : {}) };
  });
}

/** Tech, AI and buzzword overload. */
const STARTUP = items('startup', [
  ['rocket', 'Disrupting my own bandwidth'],
  ['brain', 'Ideating next-gen paradigms'],
  ['chart_with_upwards_trend', 'Optimizing cross-functional synergies'],
  ['bulb', 'Double-clicking on deep work'],
  ['fire', 'Scaling mission-critical deliverables'],
  ['globe_with_meridians', 'Aligning on north-star metrics'],
  ['zap', 'Hacking growth vectors (eating lunch)', 60],
  ['dart', 'Pivoting to high-leverage outcomes'],
  ['hammer_and_wrench', 'Building the plane while flying it'],
  ['battery', 'Recharging human capital (AFK)', 30],
  ['handshake', 'Circling back to low-hanging fruit'],
  ['unicorn_face', '10x-ing my personal velocity'],
  ['ocean', 'Boiling the ocean, BRB', 20],
  ['bar_chart', 'Unlocking actionable insights'],
  ['robot_face', 'Leveraging generative AI paradigms'],
  ['unicorn_face', 'Chasing unicorn-level valuations'],
  ['cloud', 'Migrating thoughts to the cloud'],
  ['chains', 'Decentralizing my to-do list'],
  ['dna', 'Hacking the growth algorithm'],
  ['crystal_ball', 'Future-proofing my calendar'],
  ['flying_saucer', 'Disrupting the status quo'],
  ['firecracker', 'Blowing up traditional silos'],
  ['ocean', 'Surfing the innovation wave'],
  ['magnet', 'Attracting inbound momentum'],
  ['shield', 'Mitigating existential blockers'],
  ['test_tube', 'A/B testing my work ethic'],
  ['chart_with_downwards_trend', 'Minimizing friction points'],
  ['trophy', 'Operationalizing pure excellence'],
  ['sparkles', 'Monetizing my attention span'],
  ['gem', 'Productizing my personal brand'],
  ['moneybag', 'Securing a Series A of snacks'],
  ['unicorn_face', 'Pre-revenue, post-lunch'],
  ['rocket', 'Hyper-scaling my Tuesday'],
  ['chart_with_upwards_trend', 'Growth-hacking my inbox zero'],
  ['crystal_ball', 'Forecasting Q1 vibes'],
  ['globe_with_meridians', 'Going global (from my desk)'],
  ['key', 'Unlocking exponential synergy'],
  ['magnet', 'Magnetizing thought leadership'],
  ['zap', 'Turbocharging the value chain'],
  ['telescope', 'Scanning the competitive landscape'],
  ['mega', 'Amplifying the brand narrative'],
  ['dart', 'Triangulating product-market fit'],
  ['dna', 'Sequencing our culture DNA'],
  ['chains', 'Putting my calendar on the blockchain'],
  ['flying_saucer', 'Beaming up to the C-suite'],
  ['gear', 'Tuning the growth engine'],
  ['bulb', 'Crowdsourcing my own ideas'],
  ['brain', 'Training my gut instinct'],
  ['fire', 'Burning down the backlog'],
  ['seedling', 'Seeding the next unicorn'],
  ['hourglass', 'Compressing the time-to-value'],
  ['package', 'Shipping value, not features'],
  ['chart_with_upwards_trend', 'Riding the hockey stick'],
  ['dart', 'Hitting the quarterly north star'],
  ['hammer_and_wrench', 'Retooling the operating model'],
  ['sparkles', 'Infusing AI into everything'],
  ['robot_face', 'Automating my own job (slowly)'],
  ['cloud', 'Moving fast and breaking nothing'],
  ['trophy', 'Winning the war for talent'],
  ['mag', 'Mining the long tail'],
  ['rocket', 'Achieving escape velocity'],
  ['eyes', 'Monitoring the market signals'],
  ['bar_chart', 'Slicing and dicing the data'],
  ['globe_with_meridians', 'Localizing the global strategy'],
]);

/** Fake productivity and deep work. */
const FOCUS = items('focus', [
  ['rocket', 'Maximizing core competencies', 90],
  ['brain', 'Architecting scalable solutions', 90],
  ['chart_with_upwards_trend', 'Driving hyper-growth initiatives', 90],
  ['bulb', 'Cultivating thought leadership', 60],
  ['fire', 'Executing high-impact sprints', 90],
  ['globe_with_meridians', 'Streamlining end-to-end workflows', 90],
  ['zap', 'Accelerating digital transformation', 90],
  ['dart', 'Focusing on needle-moving tasks', 90],
  ['hammer_and_wrench', 'Refactoring legacy mindsets', 90],
  ['bar_chart', 'Synthesizing key takeaways', 60],
  ['jigsaw', 'Connecting the strategic dots', 60],
  ['building_construction', 'Laying the foundational runway', 90],
  ['telescope', 'Expanding our holistic vision', 60],
  ['gear', 'Greasing the operational flywheel', 90],
  ['gem', 'Polishing mission-critical assets', 60],
  ['headphones', 'Deep-diving into deep work', 120],
  ['no_bell', 'Muting noise to amplify signal', 90],
  ['lock', 'Ring-fencing my focus time', 120],
  ['mute', 'Going heads-down on deliverables', 90],
  ['shield', 'Protecting my maker schedule', 120],
  ['memo', 'Drafting a one-pager about the one-pager', 90],
  ['books', 'Upskilling on upskilling', 60],
  ['stopwatch', 'Time-boxing for maximum throughput', 45],
  ['hourglass_flowing_sand', 'Entering a flow-state initiative', 90],
  ['candle', 'Cultivating a focus-first culture', 120],
  ['black_nib', 'Wordsmithing the narrative', 60],
  ['desktop_computer', 'Single-threading on one priority', 90],
  ['brain', 'Thinking strategically (eyes closed)', 20],
  ['sparkles', 'Polishing the deliverable (again)', 60],
  ['bulb', 'Incubating a game-changing idea', 45],
  ['mag', 'Doing a deep dive on the deep dive', 90],
  ['pencil2', 'Whiteboarding the target state', 60],
  ['compass', 'Calibrating the strategic direction', 60],
  ['bar_chart', 'Crunching the numbers, quietly', 60],
  ['rocket', 'Launching a personal moonshot', 90],
  ['crown', 'Owning my deliverables end-to-end', 90],
  ['key', 'Unlocking my flow state', 90],
  ['seedling', 'Nurturing a long-term initiative', 90],
  ['door', 'Closing the door on distractions', 60],
  ['alarm_clock', 'Sprinting until 16:00', 120],
  ['zipper_mouth_face', 'Operating in stealth mode', 90],
  ['see_no_evil', 'Triaging notifications into the void', 60],
  ['hear_no_evil', 'Filtering out the noise floor', 60],
  ['fire', 'Torching my to-do list', 60],
  ['tomato', 'Pomodoro-ing with intent', 25],
  ['fishing_pole_and_fish', 'Fishing for the big rock', 60],
]);

/** Meetings, emails and alignment. */
const MEETING = items('meeting', [
  ['handshake', 'Fostering stakeholder alignment', 45],
  ['speaking_head_in_silhouette', 'Taking this conversation offline', 30],
  ['arrows_counterclockwise', 'Circling back on action items', 30],
  ['pushpin', 'Parking-lotting non-core ideas', 30],
  ['mega', 'Evangelizing the product roadmap', 45],
  ['compass', 'Navigating cross-team dependencies', 45],
  ['satellite', 'Pinging bandwidth availability', 15],
  ['date', 'Syncing on Q4 deliverables', 45],
  ['scales', 'Balancing competing priorities', 45],
  ['bridge_at_night', 'Bridging the communication gap', 30],
  ['microphone', 'Unmuting for strategic input', 15],
  ['inbox_tray', 'Triaging high-priority escalations', 45],
  ['busts_in_silhouette', 'Socializing the proposal', 45],
  ['clipboard', 'Capturing action items (and actions)', 30],
  ['calendar', 'Rescheduling the reschedule', 30],
  ['video_camera', 'Maintaining executive presence on camera', 60],
  ['mute', 'Mastering the art of the mute', 30],
  ['telephone_receiver', 'Hopping on a quick sync', 15],
  ['memo', 'Documenting the learnings from learnings', 45],
  ['email', 'Replying-all with intent', 15],
  ['speech_balloon', 'Gathering cross-functional feedback', 45],
  ['thinking_face', 'Pausing for strategic reflection', 30],
  ['raised_hand', 'Raising a blocking concern', 30],
  ['eyes', 'Staying looped in, quietly', 45],
  ['alarm_clock', 'Time-boxing the standup', 15],
  ['scroll', 'Reviewing the deck about the deck', 45],
  ['coffee', 'Holding a coffee-fueled alignment', 30],
  ['hourglass', 'Extending the meeting by consensus', 30],
  ['scales', 'Negotiating the scope of the scope', 45],
  ['chart_with_downwards_trend', 'Contextualizing the quarterly variance', 45],
  ['handshake', 'Securing executive buy-in', 45],
  ['dart', 'Driving to a decision (eventually)', 45],
  ['pushpin', 'Tabling this for the next sync', 15],
  ['hugging_face', 'Providing radically candid feedback', 30],
  ['mega', 'Presenting the all-hands narrative', 60],
  ['date', 'Planning the planning session', 45],
  ['arrows_counterclockwise', 'Looping in the right stakeholders', 15],
  ['bulb', 'Facilitating a brainstorm workshop', 90],
  ['compass', 'Aligning on the agenda for the agenda', 30],
  ['telescope', 'Socializing the vision internally', 45],
  ['bridge_at_night', 'Escalating to the working group', 30],
]);

/** Stepping away, part one: nutrition. */
const FOOD = items('food', [
  ['green_salad', 'Refueling the human engine', 45],
  ['coffee', 'Fueling cognitive throughput', 10],
  ['sandwich', 'Executing a midday nutrition pivot', 45],
  ['fork_and_knife', 'Executing a lunch-based offsite', 60],
  ['coffee', 'Caffeinating for peak performance', 10],
  ['pizza', 'Aligning the team on pizza', 60],
  ['ramen', 'Slurping at an operational pace', 45],
  ['croissant', 'Carb-loading the morning stand-up', 20],
  ['tea', 'Steeping a strategic mindset', 15],
  ['hamburger', 'Stress-testing the burger roadmap', 45],
  ['taco', 'Pivoting to a taco strategy', 45],
  ['burrito', 'Wrapping up the lunch deliverable', 45],
  ['sushi', 'Rolling out the sushi initiative', 60],
  ['cookie', 'Securing quick wins (cookies)', 15],
  ['doughnut', 'Fueling the donut-driven standup', 20],
  ['cake', 'Celebrating a milestone (cake)', 20],
  ['ice_cream', 'Cooling down the burn rate', 15],
  ['avocado', 'Onboarding avocado toast', 30],
  ['baguette_bread', 'Sourcing artisanal carbohydrates', 20],
  ['cheese_wedge', 'Curating a cheese portfolio', 45],
  ['bacon', 'Double-clicking on second breakfast', 30],
  ['fries', 'Optimizing for fries per hour', 45],
  ['popcorn', 'Snacking at the strategy offsite', 15],
  ['spaghetti', 'Carb-loading for Q4', 45],
  ['curry', 'Spicing up the lunch roadmap', 45],
  ['bubble_tea', 'Leveraging a boba break', 30],
  ['stew', 'Slow-cooking a mid-day sync', 45],
  ['dumpling', 'Dumpling-driven stakeholder engagement', 45],
  ['apple', 'Maintaining a balanced portfolio (fruit)', 10],
  ['chocolate_bar', 'Injecting emergency sugar capital', 10],
  ['banana', 'Banking potassium for the afternoon', 5],
  ['beer', 'Networking after hours', 90],
  ['cut_of_meat', 'Investing in protein-led growth', 60],
  ['egg', 'Cracking the breakfast code', 20],
  ['pancakes', 'Stacking pancakes at scale', 30],
  ['hot_pepper', 'Adding heat to the lunch pipeline', 30],
  ['milk_glass', 'Hydrating the human capital', 10],
  ['fork_and_knife', 'Lunching with intent', 60],
]);

/** Stepping away, part two: AFK. */
const AWAY = items('away', [
  ['battery', 'Optimizing personal sustainability (AFK)', 30],
  ['walking', 'Stepping away for async ideation', 20],
  ['sparkles', 'De-risking burnout metrics', 20],
  ['electric_plug', 'Unplugging to maximize ROI', 30],
  ['herb', 'Touching grass for creative synergy', 20],
  ['sleeping', 'Offline for mandatory system reboot'],
  ['walking', 'Taking a walking one-on-one', 20],
  ['bike', 'Commuting for work-life synergy', 30],
  ['runner', 'Cardio-based problem solving', 60],
  ['palm_tree', 'Out of office, in the zone'],
  ['house', 'Leveraging the remote-first model'],
  ['train2', 'Rebalancing on the 17:42', 60],
  ['dog', 'Walking the dog (stakeholder)', 20],
  ['sleeping', 'Logging off for system maintenance'],
  ['car', 'Commuting at velocity', 30],
  ['bus', 'Transiting between deliverables', 30],
  ['airplane', 'Traveling for strategic alignment'],
  ['swimmer', 'Refreshing the neural pathways', 60],
  ['tooth', 'Investing in oral infrastructure', 60],
  ['baby', 'Handling a family-side deliverable', 45],
  ['school_satchel', 'Executing the school-run sprint', 45],
  ['shopping_cart', 'Sourcing groceries strategically', 45],
  ['wave', 'Back in five (fifteen)', 15],
  ['door', 'Stepping out of the building', 20],
  ['bed', 'Sunsetting for the evening'],
  ['tent', 'Disconnecting to reconnect'],
  ['beach_with_umbrella', 'On sabbatical, effective immediately'],
  ['luggage', 'Relocating the office to a hotel'],
  ['mailbox', 'Handling an offline deliverable', 30],
  ['mountain_bicyclist', 'Cross-training for peak output', 90],
  ['sunny', 'Harvesting vitamin D', 30],
  ['umbrella', 'Weathering the external headwinds', 30],
  ['stethoscope', 'Scheduling a health checkpoint', 60],
  ['house_with_garden', 'Working from my home campus'],
  ['battery', 'Charging to 100 percent', 30],
  ['herb', 'Greening the creative process', 20],
]);

/** Shipping, for the merge-train crowd. */
const SHIP = items('ship', [
  ['steam_locomotive', 'Boarding the merge train', 30],
  ['fire', 'Firefighting the pipeline', 60],
  ['white_check_mark', 'Closing the loop on the merge', 30],
  ['rocket', 'Deploying value to production', 30],
  ['crossed_fingers', 'Awaiting CI confirmation', 20],
  ['test_tube', 'Stabilizing a flaky test', 60],
  ['mag', 'Reviewing merge requests', 45],
  ['package', 'Cutting a release', 60],
  ['vertical_traffic_light', 'Awaiting a green light', 20],
  ['checkered_flag', 'Crossing the finish line', 20],
  ['tada', 'Celebrating a clean deploy', 30],
  ['recycle', 'Rebasing for alignment', 20],
  ['eyes', 'Monitoring post-release metrics', 30],
  ['rotating_light', 'Covering the on-call rotation', 120],
  ['bug', 'Resolving a critical defect', 60],
  ['wrench', 'Hotfixing with urgency', 45],
  ['pray', 'Deploying with executive confidence', 20],
  ['dancer', 'Merging in lockstep', 20],
  ['bomb', 'De-risking a Friday deploy', 20],
  ['ship', 'Shipping on schedule (ish)', 60],
  ['airplane_departure', 'Taking the release off the runway', 30],
  ['label', 'Tagging the release candidate', 20],
  ['ambulance', 'Triaging a production escalation', 45],
  ['fire_extinguisher', 'Extinguishing a self-inflicted fire', 45],
]);

const MONDAY = items('monday', [
  ['coffee', 'Onboarding the new week', 60],
  ['zzz', 'Rebooting for Monday morning', 60],
  ['sleepy', 'Ramping up to full capacity', 90],
  ['weary', 'Absorbing the weekly kickoff', 90],
  ['sunrise', 'Launching a fresh fiscal week', 120],
  ['calendar', 'Planning the week (ignoring the plan)', 60],
  ['muscle', 'Mobilizing Monday momentum', 90],
  ['inbox_tray', 'Triaging the weekend backlog', 60],
  ['tea', 'Warming up the engines', 30],
  ['robot_face', 'Running on autopilot until 10:00', 60],
  ['upside_down_face', 'Pivoting into the week', 60],
  ['pleading_face', 'Requesting grace on Monday', 60],
]);

const FRIDAY = items('friday', [
  ['beers', 'Wrapping the week (no deploys)'],
  ['sunglasses', 'Entering low-power Friday mode'],
  ['tada', 'Celebrating the weekly close'],
  ['no_entry_sign', 'Enforcing the Friday deploy freeze'],
  ['sparkles', 'Only low-risk changes today'],
  ['partying_face', 'Offboarding the work week'],
  ['cocktail', 'Networking at an offsite (mentally)'],
  ['clinking_glasses', 'Toasting the sprint outcomes'],
  ['sunny', 'Sunsetting the week'],
  ['dancer', 'Transitioning to weekend mode'],
  ['musical_note', 'Syncing to the Friday playlist'],
  ['airplane', 'Preparing for weekend departure'],
  ['pizza', 'Hosting a Friday pizza stand-up'],
  ['ice_cube', 'Freezing production until Monday'],
  ['crossed_fingers', 'Hoping for zero pages'],
  ['eyes', 'Monitoring the clock closely'],
  ['battery', 'Running at 3 percent capacity'],
  ['ghost', 'Ghosting the week (professionally)'],
]);

const XMAS = items('xmas', [
  ['christmas_tree', 'Decking the roadmap'],
  ['santa', 'Auditing the list (the backlog)'],
  ['snowflake', 'Freezing the roadmap for winter'],
  ['gift', 'Unwrapping Q1 deliverables'],
  ['star2', 'Entering the holiday freeze'],
  ['bell', 'Jingling all the way to EOY'],
  ['mrs_claus', 'Delivering by the midnight SLA'],
  ['cookie', 'Sourcing cookies for Santa', 20],
  ['milk_glass', 'Pairing milk with cookies', 15],
  ['champagne', 'Pre-celebrating the year-end close'],
  ['scarf', 'Winterizing the operating model'],
  ['cold_face', 'Operating below optimal temperature'],
  ['evergreen_tree', 'Branching for the holidays'],
  ['candle', 'Embracing a quiet Q4'],
  ['fireworks', 'Launching the new fiscal year'],
  ['ribbon', 'Wrapping the year-end deliverables'],
  ['chestnut', 'Roasting chestnuts and the roadmap'],
  ['tangerine', 'Optimizing clementine intake'],
  ['pray', 'Grateful for the year (mostly)'],
  ['sleeping', 'Entering holiday hibernation mode'],
]);

export interface Pack { id: string; label: string; items: StatusItem[] }

const PACKS: Pack[] = [
  { id: 'startup', label: 'startup', items: STARTUP },
  { id: 'focus', label: 'focus', items: FOCUS },
  { id: 'meeting', label: 'meeting', items: MEETING },
  { id: 'food', label: 'food', items: FOOD },
  { id: 'away', label: 'away', items: AWAY },
  { id: 'ship', label: 'ship', items: SHIP },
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
/** Mundane human activities in corporate clothes: "Executing a midday nutrition pivot". */
const MUNDANE = [
  'midday nutrition pivot', 'hydration sprint', 'restroom offsite', 'caffeine-led sync', 'cognitive reboot', 'strategic power nap', 'biological break',
  'mandatory system reboot', 'decompression retrospective', 'ergonomic realignment', 'snack-based standup', 'walking meeting (no agenda)',
  'lunch-and-learn (lunch only)', 'quarterly stretch goal', 'mindfulness deep dive', 'low-power mode', 'sleep-based reset', 'window-gazing session',
];
const MUNDANE_VERBS = ['Executing a', 'Scheduling a', 'Running a', 'Launching a', 'Facilitating a', 'Hosting a', 'Piloting a'];
/** The honest part, in brackets: short. */
const TRUTHS = [
  'eating lunch', 'AFK', 'BRB', 'coffee', 'in a call', 'thinking', 'reading Slack', 'on mute', 'offline', 'napping', '5 min', 'on a walk', 'on hold',
  'ask me later', 'in my head', 'lunch', 'off-site',
];
/** For the mundane shape: an emoji that fits a nap, a lunch or a walk. */
const HUMAN_EMOJI = ['sleeping', 'coffee', 'walking', 'green_salad', 'battery', 'herb', 'electric_plug', 'sandwich', 'tea'] as const;
const EMOJI = [
  'rocket', 'brain', 'bulb', 'fire', 'dart', 'zap', 'unicorn_face', 'chart_with_upwards_trend', 'crystal_ball', 'ocean', 'globe_with_meridians', 'handshake',
  'sparkles', 'gem', 'trophy', 'telescope', 'jigsaw', 'mega', 'key', 'seedling', 'muscle', 'bar_chart', 'world_map', 'scales', 'white_check_mark', 'package',
  'mag', 'runner', 'gear', 'compass', 'magnet', 'shield', 'robot_face', 'flying_saucer',
] as const;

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
  for (let tries = 0; ; tries++) {
    // "Optimizing cross-functional synergies", "Driving stakeholder buy-in", "Disrupting my own bandwidth", "Hosting a strategic power nap"
    const shape = Math.floor(rnd() * 7);
    const code = shape <= 4 ? pick(rnd, EMOJI) : pick(rnd, HUMAN_EMOJI);
    const glyph = E[code];
    const core = shape <= 1 ? pick(rnd, VERBS) + ' ' + pick(rnd, ADJECTIVES) + ' ' + pick(rnd, NOUNS)
      : shape === 2 ? pick(rnd, VERBS) + ' ' + pick(rnd, NOUNS)
      : shape <= 4 ? pick(rnd, VERBS) + (shape === 3 ? ' my own ' : ' my ') + pick(rnd, PERSONAL)
      : pick(rnd, MUNDANE_VERBS) + ' ' + pick(rnd, MUNDANE);
    const withTruth = shape <= 4 && rnd() < 0.3 ? core + ' (' + pick(rnd, TRUTHS) + ')' : core;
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
