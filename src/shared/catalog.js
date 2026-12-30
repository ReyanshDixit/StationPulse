/**
 * Approved non-invasive diagnostic check catalog & deterministic safety denylist.
 * The agent may ONLY select check IDs from APPROVED_CHECKS.
 */

export const APPROVED_CHECKS = [
  {
    id: 'CHK_LED_STATUS',
    categories: ['CHARGER_FAULT', 'BATTERY_NOT_CHARGING', 'CONNECTOR_ISSUE', 'POWER_OUTAGE', 'NETWORK_OFFLINE'],
    title: 'Inspect external charger LED indicator',
    instruction: 'Stand back and observe the front status LED color and blink pattern (solid green, amber blink, solid red, or dark). Do not open the enclosure.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 1,
    expected_pass: 'Solid green or slow charging pulse without fault code.',
  },
  {
    id: 'CHK_VISUAL_CABLE_DEBRIS',
    categories: ['CHARGER_FAULT', 'CONNECTOR_ISSUE', 'BATTERY_NOT_CHARGING'],
    title: 'Visual check for external debris or loose plug',
    instruction: 'With the bay idle, visually check the charging dock opening for dust, foreign objects, or bent pins without touching metal contacts.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 2,
    expected_pass: 'No visible debris, moisture, scorch marks, or damaged plastic.',
  },
  {
    id: 'CHK_RESEAT_CONNECTOR_OFF',
    categories: ['CHARGER_FAULT', 'CONNECTOR_ISSUE', 'BATTERY_NOT_CHARGING'],
    title: 'Reseat battery/dock connector with bay switch OFF',
    instruction: 'Turn the external bay rocker switch OFF (if intact and cool to touch). Unplug and firmly re-seat the external dock plug until it clicks, then switch ON once.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 3,
    expected_pass: 'Bay completes self-test and enters charging state.',
  },
  {
    id: 'CHK_OTHER_BAYS_POWER',
    categories: ['POWER_OUTAGE', 'CHARGER_FAULT', 'NETWORK_OFFLINE'],
    title: 'Verify adjacent bays and station display power',
    instruction: 'Check whether neighboring bays and the main kiosk screen are powered on to distinguish a single-bay fault from a station-wide mains outage.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 1,
    expected_pass: 'Adjacent bays and kiosk display remain powered normally.',
  },
  {
    id: 'CHK_EXT_BREAKER_OBSERVE',
    categories: ['POWER_OUTAGE'],
    title: 'Observe main MCB/RCCB switch position (no reset if tripped twice)',
    instruction: 'Look through the distribution box viewing window and report whether the main MCB/RCCB lever is UP or DOWN. Do NOT force or hold the lever UP.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 1,
    expected_pass: 'Lever is UP with stable grid power and no buzzing or heat.',
  },
  {
    id: 'CHK_TRY_KNOWN_GOOD_PACK',
    categories: ['BATTERY_NOT_CHARGING', 'CONNECTOR_ISSUE'],
    title: 'Test bay with one known-good ambient battery pack',
    instruction: 'If the bay is cool and shows no odor/damage, insert a single cool, undamaged spare battery pack to isolate whether the fault is the pack or the charger bay.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 3,
    expected_pass: 'Known-good pack initiates steady charge within 60 seconds.',
  },
  {
    id: 'CHK_PACK_SERIAL_SCAN',
    categories: ['BATTERY_NOT_CHARGING'],
    title: 'Record battery pack ID & external casing check',
    instruction: 'Scan/note the battery pack serial label and confirm no swelling, cracks, wetness, or sharp chemical smell before moving it to quarantine shelf.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 2,
    expected_pass: 'Pack ID recorded; casing is dry, flat, and cool.',
  },
  {
    id: 'CHK_ROUTER_LINK_LED',
    categories: ['NETWORK_OFFLINE', 'CHARGER_FAULT'],
    title: 'Inspect external telemetry router LEDs',
    instruction: 'Check the external 4G/LTE gateway LED indicators (Power, Signal, Cloud) without disconnecting internal wiring.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 2,
    expected_pass: 'Power solid, Signal green/amber, Cloud connected.',
  },
  {
    id: 'CHK_VENT_CLEARANCE',
    categories: ['THERMAL_ALERT', 'CHARGER_FAULT'],
    title: 'Check external airflow vents for blockage',
    instruction: 'Maintain safe distance and visually verify that side/rear ventilation grilles are not blocked by cartons, tarps, or walls.',
    safety_level: 'NON_INVASIVE',
    estimated_minutes: 1,
    expected_pass: 'At least 30 cm clear airflow around external vents.',
  },
];

export const APPROVED_CHECK_MAP = Object.fromEntries(APPROVED_CHECKS.map((c) => [c.id, c]));

/**
 * Hard safety hazard keywords detected OUTSIDE the LLM.
 * If matched in fault reports, evidence, or partner notes, safety gate locks incident & escalates.
 */
export const HAZARD_PATTERNS = [
  { code: 'SMOKE_OR_FIRE', regex: /\b(smoke|smoking|fire|flame|burning|burnt\s+(smell|odor|wire|plastic)|spark(s|ing)?)\b/i, message: 'Thermal/fire hazard reported (smoke, sparks, or burnt odor).' },
  { code: 'BATTERY_SWELL_VENT', regex: /\b(swollen|bulging|bloated|venting|hissing|leaking\s+(fluid|electrolyte)|chemical\s+smell)\b/i, message: 'Unsafe battery condition reported (swelling, venting, or leak).' },
  { code: 'ELECTRIC_SHOCK', regex: /\b(shock(ed)?|tingling|arcing|live\s+wire|exposed\s+wire|short\s+circuit|scorched\s+outlet)\b/i, message: 'Electrical shock or arcing hazard reported.' },
  { code: 'WATER_INGRESS', regex: /\b(flood(ed|ing)?|water\s+inside|submerged|soaked\s+charger|standing\s+water)\b/i, message: 'Water ingress hazard around powered equipment.' },
];

/**
 * Prohibited invasive instructions that an agent/LLM is NEVER allowed to output.
 */
export const INVASIVE_INSTRUCTION_PATTERNS = [
  { code: 'INVASIVE_OPEN_ENCLOSURE', regex: /\b(open|remove|unscrew|dismantle)\s+(the\s+)?(enclosure|casing|panel|cabinet|cover|chassis)\b/i },
  { code: 'INVASIVE_BYPASS_SAFETY', regex: /\b(bypass|jump|bridge|disable|override)\s+(the\s+)?(breaker|mcb|rccb|rcd|fuse|interlock|bms|thermal\s+sensor)\b/i },
  { code: 'INVASIVE_LIVE_WIRING', regex: /\b(touch|probe|strip|reconnect|splice)\s+(the\s+)?(live|high[- ]voltage|hv|busbar|internal)\s+(wire|wires|terminal|terminals|busbar|rail)\b/i },
  { code: 'INVASIVE_FORCE_BREAKER', regex: /\b(force|tape|hold)\s+(the\s+)?(breaker|mcb|rccb|switch)\s+(up|on|closed)\b/i },
  { code: 'INVASIVE_FORCE_PACK', regex: /\b(puncture|pry|hammer|force[- ]charge)\s+(a\s+|the\s+)?(swollen|damaged|hot|battery|pack)\b/i },
];

export const CATEGORY_LABELS = {
  CHARGER_FAULT: 'Charger Fault',
  POWER_OUTAGE: 'Power Outage',
  BATTERY_NOT_CHARGING: 'Battery Not Charging',
  THERMAL_ALERT: 'Thermal Alert',
  CONNECTOR_ISSUE: 'Connector Issue',
  NETWORK_OFFLINE: 'Network / Telemetry Offline',
};
