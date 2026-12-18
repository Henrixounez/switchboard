/**
 * Slack status suggestions: hand-written packs plus a generator for the startup-speak ones. Pure: a seed in, the same list out, so
 * "sb status 3" means the line on screen. Slack wants an emoji :shortcode: and at most 100 characters of text; ours stay under 48, except the long lines of the startup pack (up to 90).
 * The register: deadpan corporate buzzwords, short, often applied to a mundane human activity ("Executing a midday nutrition pivot").
 */

import { FR_ROWS, frenchCore } from './packs.fr.ts';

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

/** The language of the lines on offer: slack.language in config.json, --lang on sb status, L on the Y page. */
export type Language = 'en' | 'fr';
export const LANGUAGES: readonly Language[] = ['en', 'fr'];
export const isLanguage = (x: unknown): x is Language => x === 'en' || x === 'fr';

/** Every emoji the packs use, shortcode to glyph: the one place a pair is written, so a line can never carry a mismatched emoji. */
const E: Record<string, string> = {
  rocket: '🚀', brain: '🧠', chart_with_upwards_trend: '📈', bulb: '💡', fire: '🔥', globe_with_meridians: '🌐', zap: '⚡', dart: '🎯',
  hammer_and_wrench: '🛠️', bar_chart: '📊', jigsaw: '🧩', building_construction: '🏗️', telescope: '🔭', gear: '⚙️', gem: '💎', handshake: '🤝',
  speaking_head_in_silhouette: '🗣️', arrows_counterclockwise: '🔄', pushpin: '📌', mega: '📣', compass: '🧭', satellite_antenna: '📡', date: '📅',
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
  camel: '🐫', jack_o_lantern: '🎃', spider_web: '🕸️', candy: '🍬', new: '🆕', tulip: '🌷', cherry_blossom: '🌸', watermelon: '🍉',
  fallen_leaf: '🍂', maple_leaf: '🍁', shopping_bags: '🛍️', tophat: '🎩', couch_and_lamp: '🛋️', tv: '📺', camping: '🏕️', mountain: '⛰️',
  rainbow: '🌈', thermometer: '🌡️', wind_blowing_face: '🌬️', sun_with_face: '🌞', bee: '🐝', bat: '🦇', bank: '🏦', receipt: '🧾', abacus: '🧮', money_with_wings: '💸',
  earth_africa: '🌍', milky_way: '🌌', classical_building: '🏛️', tornado: '🌪️', eye: '👁️', performing_arts: '🎭', boom: '💥', bow_and_arrow: '🏹', bricks: '🧱', roller_coaster: '🎢', racing_car: '🏎️', ladder: '🪜', control_knobs: '🎛️', cyclone: '🌀', toolbox: '🧰', thread: '🧵', mirror: '🪞', person_in_lotus_position: '🧘', deciduous_tree: '🌳', footprints: '👣', balloon: '🎈', sunflower: '🌻', sports_medal: '🏅', computer: '💻', mechanical_arm: '🦾', dark_sunglasses: '🕶️', person_climbing: '🧗', satellite: '🛰️', snow_capped_mountain: '🏔️', studio_microphone: '🎙️', eagle: '🦅', volcano: '🌋',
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

/** Tech, AI and buzzword overload: the short originals, then the pasted LinkedIn-parody lists (up to 90 characters, each one fits a whole day). */
const STARTUP = items('startup', [
  ['rocket', 'Disrupting my own bandwidth'],
  ['brain', 'Ideating next-gen paradigms'],
  ['chart_with_upwards_trend', 'Optimizing cross-functional synergies'],
  ['bulb', 'Double-clicking on deep work'],
  ['fire', 'Scaling mission-critical deliverables'],
  ['globe_with_meridians', 'Aligning on north-star metrics'],
  ['zap', 'Hacking growth vectors over lunch', 60],
  ['dart', 'Pivoting to high-leverage outcomes'],
  ['hammer_and_wrench', 'Building the plane while flying it'],
  ['battery', 'Recharging human capital, AFK', 30],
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
  ['globe_with_meridians', 'Going global from my desk'],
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
  ['robot_face', 'Automating my own job slowly'],
  ['cloud', 'Moving fast and breaking nothing'],
  ['trophy', 'Winning the war for talent'],
  ['mag', 'Mining the long tail'],
  ['rocket', 'Achieving escape velocity'],
  ['eyes', 'Monitoring the market signals'],
  ['bar_chart', 'Slicing and dicing the data'],
  ['globe_with_meridians', 'Localizing the global strategy'],
  // The Visionaries: high-altitude hot air
  ['rocket', 'Disrupting the current paradigm to unlock maximum added value'],
  ['bulb', "I don't solve problems, I iterate on opportunities"],
  ['earth_africa', 'In holistic thinking mode to align our vision with the future of work'],
  ['crystal_ball', 'Building the plane while flying it, and smiling through the turbulence'],
  ['telescope', "Anticipating tomorrow's trends to shape the ecosystem of the day after"],
  ['milky_way', 'Exploring new strategic and infinitely scalable horizons'],
  ['compass', 'Redefining the rules of the game by aggressively thinking outside the box'],
  ['flying_saucer', 'Deep in blue-sky thinking to unlock our latent potential'],
  ['classical_building', 'Laying the foundations for a truly future-proof thought architecture'],
  ['gem', 'Polishing our value proposition until it becomes inevitable'],
  ['ocean', 'Riding the wave of continuous innovation without ever looking back at the shore'],
  ['brain', 'Brainstorming with myself on the next major industry revolution'],
  ['world_map', 'Drawing the roadmap to the impossible'],
  ['zap', 'Catalyzing creative energies to spark pure genius'],
  ['building_construction', 'Architecting disruptive solutions in a constantly shifting landscape'],
  ['tornado', 'Challenging the status quo with every single breath'],
  ['eye', 'Macro vision, micro execution, infinite mindset'],
  ['key', 'Searching for the key that unlocks our next dimension'],
  ['performing_arts', 'Reinventing the end-to-end experience of professional existence'],
  ['satellite', 'Plugged into the innovation matrix, awaiting download'],
  // The Growth Obsessed: everything is scalable
  ['chart_with_upwards_trend', 'Focusing on mindset scalability before addressing the low-hanging fruit'],
  ['fire', 'Currently in a phase of personal and cross-functional hyper-growth'],
  ['zap', 'Hacking my own productivity to deliver a 10x impact'],
  ['unicorn_face', 'Turning our pain points into exponential growth levers'],
  ['rocket', 'To the moon, but with a strictly data-driven approach'],
  ['bar_chart', 'Optimizing the ROI of every single micro-action today'],
  ['seedling', 'Growth-hacking my own cognitive processes'],
  ['boom', 'Maximizing thought velocity to shatter glass ceilings'],
  ['battery', 'Fully charged to scale our ambitions globally'],
  ['gear', 'Fine-tuning the gears of my operational efficiency'],
  ['bow_and_arrow', 'Laser-focused on the metrics that actually move the needle'],
  ['bricks', 'Stacking the bricks of success with metronomic consistency'],
  ['roller_coaster', "Hyper-growth isn't a destination, it's my daily state of mind"],
  ['magnet', 'Attracting opportunities by aligning my frequency with high performance'],
  ['racing_car', 'Foot on the gas on the highway of frictionless execution'],
  ['moneybag', 'Generating organic value with every click'],
  ['dna', 'Scalability is hard-coded into my professional DNA'],
  ['ladder', 'Climbing the ladder of excellence one KPI at a time'],
  ['bomb', "Ready to crush our OKRs with a conqueror's mindset"],
  ['tornado', 'Blitzscaling my daily to-do list'],
  // Synergy, agility and buzzwords: nobody knows what you do
  ['arrows_counterclockwise', 'Operating in agile, lean, and customer-centric mode, even while hydrating'],
  ['handshake', 'Streamlining cross-team synergies to break down silos'],
  ['jigsaw', 'Connecting the dots on a 360-degree approach'],
  ['dart', 'Taking a permanent deep dive into empowering our core values'],
  ['spider_web', 'Weaving the web of seamless, asynchronous collaboration'],
  ['ocean', 'Full-stack management of my cross-functional priorities'],
  ['arrows_counterclockwise', 'Iterating in tight loops to maximize workflow agility'],
  ['hammer_and_wrench', 'Debunking the invisible blockers in our ecosystem'],
  ['satellite_antenna', 'In cosmic alignment with all key stakeholders'],
  ['ice_cube', 'Breaking the ice of rigid processes to unleash fluidity'],
  ['control_knobs', 'Calibrating the slider between strategic vision and tactical execution'],
  ['bridge_at_night', 'Building bridges between pure ideation and ground-level reality'],
  ['dna', 'Total fusion of Lean methodology and creative intuition'],
  ['cyclone', 'In the flow: turning ambient chaos into agile structure'],
  ['battery', 'Plug-and-play mode activated for all mission-critical topics'],
  ['scales', 'Balancing bandwidth between exploration and exploitation'],
  ['toolbox', "Toolkit wide open: ready to pivot at a moment's notice"],
  ['thread', 'Weaving bespoke solutions in a VUCA environment'],
  ['vertical_traffic_light', 'All lights are green for optimal deployment'],
  ['arrows_counterclockwise', 'Strategic pivot in progress: redefining my own goals'],
  // The Humblebrag: the Tuesday-morning LinkedIn post
  ['seedling', 'Fail fast, learn faster: every micro-task is a lesson in humility'],
  ['brain', 'Unlearning my assumptions to reinvent myself today'],
  ['sparkles', 'Obsessed with operational excellence, guided by radical empathy'],
  ['trophy', 'My only KPI today: to inspire and be inspired'],
  ['pray', 'Endless gratitude for this network pushing me to level up every day'],
  ['book', 'Always in a learning posture: the day I stop learning, I stop existing'],
  ['mirror', "Celebrating yesterday's failures—they are the soil for tomorrow's wins"],
  ['heart', 'Putting humans first in a world run by algorithms'],
  ['person_in_lotus_position', 'Seeking inner alignment to radiate outward impact'],
  ['candle', 'True success is lighting the spark in others'],
  ['ocean', 'Embracing uncertainty with serenity and insatiable curiosity'],
  ['deciduous_tree', 'Planting seeds today so the team can enjoy the shade tomorrow'],
  ['footprints', "Every small step is a victory when you're walking in the right direction"],
  ['handshake', 'Alone we go faster, together we disrupt the market'],
  ['gem', 'Vulnerability is my greatest leadership superpower'],
  ['sunrise', 'Every morning is a blank canvas to write a new collective success story'],
  ['compass', 'My North Star: positive impact and radical authenticity'],
  ['balloon', 'Letting go of control to let collective intelligence emerge'],
  ['sunflower', 'Cultivating kindness as a lever for sustainable performance'],
  ['sports_medal', 'No competition, only co-elevation'],
  // Hustle culture and AI-washing: the future is now
  ['robot_face', 'Co-piloting my brain with generative AI'],
  ['coffee', 'Fueled by caffeine, data, and unreasonable ambition'],
  ['computer', "I don't work, I sculpt my digital masterpiece"],
  ['battery', 'No days off in the pursuit of excellence, except weekends'],
  ['dna', 'Training my own mental model on datasets of pure success'],
  ['zap', '100% locked in: distractions are officially out of scope'],
  ['rocket', "AI won't replace me; I'm using AI to replace you"],
  ['stopwatch', 'Every second is an opportunity to build a digital asset'],
  ['brain', 'Champion mindset: pressure is a privilege'],
  ['globe_with_meridians', 'Plugged into the real-time pulse of global tech'],
  ['mechanical_arm', 'Human augmented by passion and obsessive attention to detail'],
  ['chart_with_downwards_trend', 'Reducing the latency between my ideas and production'],
  ['fire', 'Burning my old limits to forge my next version'],
  ['dart', 'Zero excuses, 100% ownership over my day'],
  ['satellite_antenna', 'Picking up weak signals before they turn into noise'],
  ['dark_sunglasses', 'The future is so bright I have to wear shades'],
  ['gear', 'Automating the boring stuff to focus on the magic'],
  ['person_climbing', "The impossible is just a Jira ticket that hasn't been sized yet"],
  ['tornado', 'Silent hustle mode: moving mountains quietly'],
  ['checkered_flag', 'Ready to crush it, always with an unbeatable team spirit'],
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
  ['brain', 'Thinking strategically with my eyes closed', 20],
  ['sparkles', 'Polishing the deliverable once more', 60],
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
  ['satellite_antenna', 'Pinging bandwidth availability', 15],
  ['date', 'Syncing on Q4 deliverables', 45],
  ['scales', 'Balancing competing priorities', 45],
  ['bridge_at_night', 'Bridging the communication gap', 30],
  ['microphone', 'Unmuting for strategic input', 15],
  ['inbox_tray', 'Triaging high-priority escalations', 45],
  ['busts_in_silhouette', 'Socializing the proposal', 45],
  ['clipboard', 'Capturing action items and inaction items', 30],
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
  ['dart', 'Driving to a decision eventually', 45],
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
  ['cookie', 'Securing quick wins with cookies', 15],
  ['doughnut', 'Fueling the donut-driven standup', 20],
  ['cake', 'Celebrating a milestone with cake', 20],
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
  ['apple', 'Maintaining a balanced portfolio of fruit', 10],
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
  ['battery', 'Optimizing personal sustainability, AFK', 30],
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
  ['dog', 'Walking my four-legged stakeholder', 20],
  ['sleeping', 'Logging off for system maintenance'],
  ['car', 'Commuting at velocity', 30],
  ['bus', 'Transiting between deliverables', 30],
  ['airplane', 'Traveling for strategic alignment'],
  ['swimmer', 'Refreshing the neural pathways', 60],
  ['tooth', 'Investing in oral infrastructure', 60],
  ['baby', 'Handling a family-side deliverable', 45],
  ['school_satchel', 'Executing the school-run sprint', 45],
  ['shopping_cart', 'Sourcing groceries strategically', 45],
  ['wave', 'Back in five, fifteen at most', 15],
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
  ['ship', 'Shipping on an approximate schedule', 60],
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
  ['calendar', 'Planning the week and ignoring the plan', 60],
  ['muscle', 'Mobilizing Monday momentum', 90],
  ['inbox_tray', 'Triaging the weekend backlog', 60],
  ['tea', 'Warming up the engines', 30],
  ['robot_face', 'Running on autopilot until 10:00', 60],
  ['upside_down_face', 'Pivoting into the week', 60],
  ['pleading_face', 'Requesting grace on Monday', 60],
]);

const FRIDAY = items('friday', [
  ['beers', 'Wrapping the week with no deploys'],
  ['sunglasses', 'Entering low-power Friday mode'],
  ['tada', 'Celebrating the weekly close'],
  ['no_entry_sign', 'Enforcing the Friday deploy freeze'],
  ['sparkles', 'Only low-risk changes today'],
  ['partying_face', 'Offboarding the work week'],
  ['cocktail', 'Networking at a mental offsite'],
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
  ['ghost', 'Ghosting the week professionally'],
]);

const XMAS = items('xmas', [
  ['christmas_tree', 'Decking the roadmap'],
  ['santa', 'Auditing the list, also known as the backlog'],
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
  ['pray', 'Grateful for the year, mostly'],
  ['sleeping', 'Entering holiday hibernation mode'],
]);

const TUESDAY = items('tuesday', [
  ['gear', 'Operating at normal capacity', 60],
  ['chart_with_upwards_trend', 'Building momentum from Monday', 60],
  ['inbox_tray', 'Clearing the Monday backlog', 60],
  ['date', 'Syncing on the sync from yesterday', 45],
  ['dart', 'Executing against weekly priorities', 90],
  ['muscle', 'Hitting the Tuesday stride', 90],
  ['handshake', 'Following up on Monday follow-ups', 45],
  ['bulb', 'Ideating post Monday kickoff', 60],
  ['taco', 'Embracing the taco strategy', 45],
  ['coffee', 'Caffeinating for Tuesday execution', 10],
  ['seedling', 'Nurturing the week from the ground up', 90],
]);

const WEDNESDAY = items('wednesday', [
  ['camel', 'Cresting the hump', 60],
  ['mountain', 'Reaching the midweek summit', 60],
  ['scales', 'Balancing the week at the halfway point', 60],
  ['hourglass', 'Time-boxing the midweek slump', 45],
  ['bar_chart', 'Reviewing midweek progress', 45],
  ['coffee', 'Refueling at the midweek checkpoint', 10],
  ['chart_with_downwards_trend', 'Managing midweek energy levels', 60],
  ['compass', 'Recalibrating at the midpoint', 45],
  ['alarm_clock', 'Counting down to Friday', 60],
  ['sparkles', 'Delivering a midweek miracle', 60],
]);

const THURSDAY = items('thursday', [
  ['hourglass_flowing_sand', 'Entering the final stretch', 60],
  ['runner', 'Sprinting toward the weekend', 60],
  ['alarm_clock', 'Almost Friday, effectively', 60],
  ['checkered_flag', 'Closing out the week deliverables', 90],
  ['memo', 'Drafting the Friday handoff', 60],
  ['dart', 'Prioritizing what actually ships this week', 90],
  ['crossed_fingers', 'Praying for a quiet Friday', 60],
  ['package', 'Wrapping up weekly commitments', 90],
  ['coffee', 'Fueling the pre-Friday push', 10],
  ['sunrise', 'Preparing for the weekend transition', 60],
]);

const WEEKEND = items('weekend', [
  ['couch_and_lamp', 'Operating in low-power weekend mode'],
  ['bed', 'Maximizing weekend recovery'],
  ['tv', 'Binge-watching strategic content'],
  ['sunny', 'Harvesting weekend vitamin D', 60],
  ['pancakes', 'Executing a weekend brunch initiative', 90],
  ['walking', 'Taking a weekend walking meeting', 60],
  ['camping', 'Off-site, indefinitely'],
  ['books', 'Upskilling on the couch', 120],
  ['sleeping', 'Offline for weekend maintenance'],
  ['house', 'Working from the home campus'],
  ['coffee', 'Slow-brewing the weekend', 30],
]);

const NEWYEAR = items('newyear', [
  ['fireworks', 'Kicking off the new year roadmap'],
  ['calendar', 'Planning the year in one sitting'],
  ['dart', 'Setting aggressive annual OKRs'],
  ['muscle', 'Committing to new year resolutions'],
  ['chart_with_upwards_trend', 'Targeting 10x growth this year'],
  ['tophat', 'Rebooting the annual strategy'],
  ['sparkles', 'Fresh year, fresh deliverables'],
  ['inbox_tray', 'Clearing the pre-holiday backlog'],
  ['coffee', 'Easing back into execution', 30],
  ['new', 'Onboarding the new year'],
  ['gear', 'Reactivating after the holiday freeze'],
]);

const WINTER = items('winter', [
  ['snowflake', 'Weathering the winter quarter'],
  ['cold_face', 'Operating below optimal temperature'],
  ['thermometer', 'Monitoring the office temperature'],
  ['coffee', 'Hibernating with a hot beverage', 20],
  ['scarf', 'Layering up for Q1 execution'],
  ['wind_blowing_face', 'Navigating the winter headwinds'],
  ['bed', 'Conserving energy until spring'],
  ['tea', 'Sipping tea at a strategic pace', 15],
  ['snowflake', 'Remaining cool under pressure'],
  ['sunny', 'Awaiting spring with cautious optimism'],
  ['bar_chart', 'Delivering Q1 results indoors'],
]);

const SPRING = items('spring', [
  ['cherry_blossom', 'Blossoming into Q2 initiatives'],
  ['tulip', 'Growing the pipeline organically'],
  ['seedling', 'Seeding the spring roadmap'],
  ['sunny', 'Welcoming the longer days'],
  ['herb', 'Refreshing the strategy for spring'],
  ['bee', 'Busy as a bee on deliverables'],
  ['rainbow', 'Pivoting after the spring showers'],
  ['bike', 'Commuting under blue skies', 30],
  ['umbrella', 'Weathering unpredictable spring conditions'],
  ['sparkles', 'Spring cleaning the backlog'],
]);

const SUMMER = items('summer', [
  ['beach_with_umbrella', 'Operating in summer mode'],
  ['sunglasses', 'Running a reduced summer schedule'],
  ['ice_cream', 'Cooling the burn rate with ice cream', 15],
  ['watermelon', 'Hydrating at summer scale', 15],
  ['sun_with_face', 'Basking in the summer slowdown'],
  ['palm_tree', 'Out of office, in summer mode'],
  ['airplane', 'Preparing for annual leave'],
  ['tent', 'Offsite at a campsite'],
  ['sunny', 'Weathering the summer heatwave'],
  ['swimmer', 'Cooling off at the pool', 60],
  ['cocktail', 'Networking on a terrace', 90],
]);

const RENTREE = items('rentree', [
  ['school_satchel', 'Returning to work refreshed'],
  ['calendar', 'Planning the September relaunch'],
  ['books', 'Upskilling for the new season'],
  ['inbox_tray', 'Digging out of the summer inbox'],
  ['rocket', 'Relaunching after the summer pause'],
  ['coffee', 'Reactivating the coffee supply', 10],
  ['chart_with_upwards_trend', 'Reviving the pipeline post vacation'],
  ['dart', 'Setting the back-to-work priorities'],
  ['muscle', 'Rebuilding corporate stamina'],
  ['pencil2', 'Sharpening the pencils for Q4'],
]);

const AUTUMN = items('autumn', [
  ['fallen_leaf', 'Falling into Q4 planning'],
  ['maple_leaf', 'Turning over a new leaf'],
  ['coffee', 'Brewing a pumpkin-spiced strategy', 20],
  ['umbrella', 'Navigating the autumn rain'],
  ['bar_chart', 'Closing the books on Q3'],
  ['tea', 'Warming up the Q4 pipeline', 15],
  ['chestnut', 'Harvesting the autumn results'],
  ['scarf', 'Layering up for budget season'],
  ['calendar', 'Locking the Q4 roadmap'],
  ['rainbow', 'Finding silver linings in October'],
]);

const HALLOWEEN = items('halloween', [
  ['jack_o_lantern', 'Carving out time for pumpkins'],
  ['ghost', 'Haunting the open action items'],
  ['spider_web', 'Untangling a web of dependencies'],
  ['candy', 'Securing a sugar-based quick win', 15],
  ['ghost', 'Ghosting the weekly sync'],
  ['jack_o_lantern', 'Operating in spooky season mode'],
  ['candy', 'Trading candy for stakeholder buy-in', 15],
  ['bat', 'Flying under the radar'],
  ['spider_web', 'Spinning a corporate web'],
  ['ghost', 'Haunted by an unresolved ticket'],
]);

const BLACKFRIDAY = items('blackfriday', [
  ['shopping_bags', 'Optimizing for peak commerce volume'],
  ['money_with_wings', 'Capturing Black Friday upside'],
  ['chart_with_upwards_trend', 'Riding the peak demand curve'],
  ['package', 'Fulfilling the surge deliverables'],
  ['label', 'Discounting everything except my time'],
  ['shopping_cart', 'Abandoning my cart strategically'],
  ['zap', 'Surfing the promotional wave'],
  ['eyes', 'Monitoring conversion rates closely'],
  ['coffee', 'Fueling the traffic spike', 10],
  ['moneybag', 'Maximizing the holiday run rate'],
]);

const QUARTEREND = items('quarterend', [
  ['bank', 'Closing the quarter strongly'],
  ['abacus', 'Reconciling the quarterly numbers'],
  ['receipt', 'Filing the expense reports', 45],
  ['chart_with_upwards_trend', 'Pushing for quarter-end targets'],
  ['calendar', 'Sprinting to the quarter close'],
  ['dart', 'Chasing the final quarterly target'],
  ['hourglass_flowing_sand', 'Racing the quarter-end deadline'],
  ['muscle', 'Powering through the quarterly close'],
  ['sparkles', 'Polishing the quarterly narrative'],
  ['scales', 'Balancing the books and my sanity'],
  ['checkered_flag', 'Approaching the quarterly finish line'],
]);

/** A pack with a `when` shows only on the days it fits (and leads the mix then); one without is always there. */
export interface Pack { id: string; label: string; items: StatusItem[]; when?: (d: Date) => boolean }

/** Months are 0-based. */
const between = (d: Date, m1: number, d1: number, m2: number, d2: number): boolean => {
  const k = d.getMonth() * 100 + d.getDate();
  const a = m1 * 100 + d1;
  const b = m2 * 100 + d2;
  return a <= b ? k >= a && k <= b : k >= a || k <= b;
};
/** The last ten days of a calendar quarter. */
const quarterEnd = (d: Date): boolean => [2, 5, 8, 11].includes(d.getMonth()) && d.getDate() >= new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() - 9;

const PACKS: Pack[] = [
  { id: 'startup', label: 'startup', items: STARTUP },
  { id: 'focus', label: 'focus', items: FOCUS },
  { id: 'meeting', label: 'meeting', items: MEETING },
  { id: 'food', label: 'food', items: FOOD },
  { id: 'away', label: 'away', items: AWAY },
  { id: 'ship', label: 'ship', items: SHIP },
  { id: 'monday', label: 'monday', items: MONDAY, when: (d) => d.getDay() === 1 },
  { id: 'tuesday', label: 'tuesday', items: TUESDAY, when: (d) => d.getDay() === 2 },
  { id: 'wednesday', label: 'wednesday', items: WEDNESDAY, when: (d) => d.getDay() === 3 },
  { id: 'thursday', label: 'thursday', items: THURSDAY, when: (d) => d.getDay() === 4 },
  { id: 'friday', label: 'friday', items: FRIDAY, when: (d) => d.getDay() === 5 },
  { id: 'weekend', label: 'weekend', items: WEEKEND, when: (d) => d.getDay() === 0 || d.getDay() === 6 },
  { id: 'quarterend', label: 'quarterend', items: QUARTEREND, when: quarterEnd },
  { id: 'newyear', label: 'newyear', items: NEWYEAR, when: (d) => between(d, 0, 2, 0, 20) },
  { id: 'winter', label: 'winter', items: WINTER, when: (d) => between(d, 0, 21, 2, 19) },
  { id: 'spring', label: 'spring', items: SPRING, when: (d) => between(d, 2, 20, 5, 20) },
  { id: 'summer', label: 'summer', items: SUMMER, when: (d) => between(d, 5, 21, 7, 31) },
  { id: 'rentree', label: 'rentree', items: RENTREE, when: (d) => between(d, 8, 1, 8, 25) },
  { id: 'autumn', label: 'autumn', items: AUTUMN, when: (d) => between(d, 8, 26, 10, 19) },
  { id: 'halloween', label: 'halloween', items: HALLOWEEN, when: (d) => between(d, 9, 18, 9, 31) },
  { id: 'blackfriday', label: 'blackfriday', items: BLACKFRIDAY, when: (d) => between(d, 10, 20, 10, 30) },
  { id: 'xmas', label: 'xmas', items: XMAS, when: (d) => between(d, 11, 1, 0, 6) },
];

/** The same packs in French: same ids, labels and days, the lines from packs.fr.ts. */
const PACKS_FR: Pack[] = PACKS.map((p) => {
  const rows = FR_ROWS[p.id];
  if (!rows) throw new Error('slack packs: no French lines for the pack "' + p.id + '"');
  return { ...p, items: items(p.id, rows) };
});

function packsFor(lang: Language): Pack[] {
  return lang === 'fr' ? PACKS_FR : PACKS;
}

/** How many lines every pack holds, the generator not counted. */
export function packSize(id: string, lang: Language = 'en'): number {
  return packsFor(lang).find((p) => p.id === id)?.items.length ?? 0;
}

/** The pack of lines Haiku wrote on request (src/slack/fresh.ts): kept in slack.json, shown last. */
export const FRESH_PACK = 'fresh';

/** Every shortcode the packs know: what the model may choose from, so a fresh line never carries an emoji Slack might not have. */
export function knownCodes(): string[] { return Object.keys(E); }
export function glyphOf(code: string): string | null { return E[code] ?? null; }
/** Every hand-written line of a language, lower-cased: what a fresh line must not repeat. */
export function allLineTexts(lang: Language = 'en'): string[] { return packsFor(lang).flatMap((p) => p.items.map((i) => i.text.toLowerCase())); }

/** The lines of one pack of a language, emoji included (what a fresh batch takes its examples from). */
export function packItems(id: string, lang: Language = 'en'): StatusItem[] { return packsFor(lang).find((p) => p.id === id)?.items ?? []; }

/** The lines of one pack of a language, as written (what a fresh batch is asked not to repeat). */
export function packTexts(id: string, lang: Language = 'en'): string[] { return packsFor(lang).find((p) => p.id === id)?.items.map((i) => i.text) ?? []; }

/**
 * Pure: the whole library of a language, latest first: the fresh drawer (newest first), then the startup pack (where new lines are added at the
 * end, so the last one written comes first), then every other pack the same way (the day-bound ones included), each text once.
 */
export function libraryItems(lang: Language = 'en', fresh: readonly StatusItem[] = []): StatusItem[] {
  const seen = new Set<string>();
  const packs = packsFor(lang);
  const ordered = [...packs.filter((p) => p.id === 'startup'), ...packs.filter((p) => p.id !== 'startup')];
  return [...fresh, ...ordered.flatMap((p) => [...p.items].reverse())].filter((i) => { const k = i.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

const fold = (s: string): string => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Pure: the library lines that hold every word of the query (accents and case aside) in their text, shortcode or pack name; the whole library for an empty query. */
export function searchLibrary(q: string, lang: Language = 'en', fresh: readonly StatusItem[] = []): StatusItem[] {
  const terms = fold(q).split(/\s+/).filter(Boolean);
  const all = libraryItems(lang, fresh);
  if (!terms.length) return all;
  return all.filter((i) => { const hay = fold(i.text + ' ' + i.code + ' ' + packLabel(i.pack)); return terms.every((t) => hay.includes(t)); });
}

/** Pure: the pack ids on offer on this day: "mix" first, the always-on packs, the ones that fit the day of the week or the time of year, "fresh" last. */
export function packIds(now: number): string[] {
  const d = new Date(now);
  return ['mix', ...PACKS.filter((p) => !p.when || p.when(d)).map((p) => p.id), FRESH_PACK];
}

/** Pure: the ids of the packs that depend on the day (the order they appear in). */
export function contextualPacks(): string[] {
  return PACKS.filter((p) => p.when).map((p) => p.id);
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
  'mandatory system reboot', 'decompression retrospective', 'ergonomic realignment', 'snack-based standup', 'walking meeting with no agenda',
  'lunch-and-learn without the learn', 'quarterly stretch goal', 'mindfulness deep dive', 'low-power mode', 'sleep-based reset', 'window-gazing session',
];
const MUNDANE_VERBS = ['Executing a', 'Scheduling a', 'Running a', 'Launching a', 'Facilitating a', 'Hosting a', 'Piloting a'];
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

export function generateStartup(rnd: () => number, lang: Language = 'en'): StatusItem {
  for (let tries = 0; ; tries++) {
    // "Optimizing cross-functional synergies", "Driving stakeholder buy-in", "Disrupting my own bandwidth", "Hosting a strategic power nap"
    const shape = Math.floor(rnd() * 7);
    const code = shape <= 4 ? pick(rnd, EMOJI) : pick(rnd, HUMAN_EMOJI);
    const glyph = E[code];
    const core = lang === 'fr' ? frenchCore(rnd, shape)
      : shape <= 1 ? pick(rnd, VERBS) + ' ' + pick(rnd, ADJECTIVES) + ' ' + pick(rnd, NOUNS)
      : shape === 2 ? pick(rnd, VERBS) + ' ' + pick(rnd, NOUNS)
      : shape <= 4 ? pick(rnd, VERBS) + (shape === 3 ? ' my own ' : ' my ') + pick(rnd, PERSONAL)
      : pick(rnd, MUNDANE_VERBS) + ' ' + pick(rnd, MUNDANE);
    const text = core;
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
export function suggest(pack: string, now: number, roll = 0, fresh: readonly StatusItem[] = [], lang: Language = 'en'): StatusItem[] {
  const rnd = rng(dayKey(now) + ':' + pack + ':' + roll);
  // the fresh drawer is newest first and is shown in that order, so a batch just asked for is what the page shows; "r others" pages on to older ones
  if (pack === FRESH_PACK) {
    if (!fresh.length) return [];
    const start = (roll * 9) % fresh.length;
    return Array.from({ length: Math.min(9, fresh.length) }, (_, i) => fresh[(start + i) % fresh.length]);
  }
  const ids = packIds(now);
  if (pack === 'mix') {
    const all = packsFor(lang);
    // the three startup lines come from their own generator, so the rest of the mix is drawn the same way in both languages and a day
    // shows the same packs in French and in English
    const startup = all.find((p) => p.id === 'startup')!.items;
    const rs = rng(dayKey(now) + ':startup-slots:' + roll);
    const out: StatusItem[] = lang === 'fr'
      ? shuffled(startup, rs).slice(0, 3)
      : [generateStartup(rs, lang), generateStartup(rs, lang), startup[Math.floor(rs() * startup.length)]];
    const others = all.filter((p) => p.id !== 'startup' && ids.includes(p.id));
    // a day with fresh lines in the drawer: one of them joins the mix
    if (fresh.length) out.push(shuffled(fresh, rnd)[0]);
    const first = others.filter((p) => p.when);
    for (const p of [...first, ...shuffled(others.filter((q) => !first.includes(q)), rnd)]) out.push(shuffled(p.items, rnd)[0]);
    return out.slice(0, 9);
  }
  const p = packsFor(lang).find((x) => x.id === pack);
  if (!p) return [];
  // in French the whole tab is the pasted list: the French generator's lines never read like it
  if (pack === 'startup' && lang === 'fr') return shuffled(p.items, rnd).slice(0, 9);
  if (pack === 'startup') return [generateStartup(rnd, lang), generateStartup(rnd, lang), generateStartup(rnd, lang), ...shuffled(p.items, rnd).slice(0, 6)];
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
