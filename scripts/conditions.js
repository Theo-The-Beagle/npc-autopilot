/**
 * Conditions: what a creature's conditions let it do, and how they change attack rolls.
 * Taken from the condition rules in dnd5e's own rules compendiums: SRD 5.1 Appendix A (2014) and
 * SRD 5.2 / PHB 2024 Appendix C (2024). Which set applies follows the world's dnd5e "Rules version" setting.
 *
 * WHAT dnd5e 6.1.1 ALREADY DOES (so we don't do it twice)
 *   - Speed 0 for grappled, paralyzed, petrified, restrained, unconscious (and 2014 exhaustion 5).
 *   - Poisoned (and 2014 exhaustion 3+): disadvantage on the creature's attack rolls.
 *   - Exhaustion: 2014 halves speed at level 2; 2024 takes 5 ft of speed and 2 off every d20 roll per level.
 * Everything else below is ours.
 *
 * THE CREATURE ITSELF
 *   Can't act (no actions at all): incapacitated, and everything that includes it (paralyzed, petrified,
 *     stunned, unconscious), plus dnd5e's "sleeping". The turn is handed to the GM, with a card saying why
 *     (end-of-turn saves and the like are the GM's).
 *   Prone: stands up first, which costs half its speed (rounded down). At speed 0 it can't stand.
 *   Its attacks have disadvantage: blinded, prone (if it can't stand), restrained, frightened (while the source
 *     of its fear is in sight), 2024 grappled (against anyone but the grappler), poisoned (dnd5e).
 *   Its attacks have advantage: invisible (unless the target has truesight or blindsight).
 *   Frightened: can't willingly move closer to the source of its fear.
 *   Charmed: can't attack the charmer.
 *   For "source" we read the condition's effect: dnd5e records the item or creature that applied it (its
 *   `origin`). A condition toggled from the Token HUD has no source; then a frightened creature stays where it is
 *   and a charmed one hands its turn to the GM, and the card says so.
 *
 * ITS TARGET
 *   Advantage: target blinded, paralyzed, petrified, restrained, stunned, unconscious; prone and within 5 ft.
 *   Disadvantage: target prone and further than 5 ft; target dodging.
 *   A hit is a critical hit: target paralyzed or unconscious and the attacker within 5 ft.
 *   Invisible targets aren't seen at all (snapshot.js), so they are never picked.
 */

/** Conditions that leave a creature unable to take any action (in either rules version). */
export const NO_ACTIONS = ["incapacitated", "paralyzed", "petrified", "stunned", "unconscious", "sleeping"];

/** Is the world on the 2024 rules? */
export function isModern() {
  return game.settings.get("dnd5e", "rulesVersion") === "modern";
}

/**
 * The tokens on the scene that caused a condition, read from its effects' origins.
 * @param {Actor5e} actor
 * @param {string} status        "frightened", "charmed", "grappled"
 * @param {Scene} scene
 * @returns {TokenDocument[]|null}   The sources; [] if it doesn't have the condition; null if it has it but
 *                                   at least one instance has no source we can find.
 */
export function conditionSources(actor, status, scene) {
  if ( !actor.statuses.has(status) ) return [];
  const sources = [];
  let unknown = false;
  for ( const effect of actor.appliedEffects ?? actor.effects ) {
    if ( !effect.statuses?.has(status) ) continue;
    const token = tokenFromOrigin(effect.origin, scene, actor);
    if ( token ) sources.push(token);
    else unknown = true;
  }
  return (unknown || !sources.length) ? null : sources;
}

/**
 * Find the token behind an effect's origin: an Item (its owner) or an Actor, on this scene.
 * The origin of a condition the creature applied to itself, or of a status toggled by hand, isn't a source.
 */
function tokenFromOrigin(origin, scene, self) {
  if ( !origin ) return null;
  let doc;
  try { doc = fromUuidSync(origin, { strict: false }); } catch { return null; }
  // Items, activities and effects all lead back to an actor.
  let actor = doc?.actor ?? (doc?.documentName === "Actor" ? doc : null) ?? doc?.parent?.actor ?? null;
  if ( !actor || (actor === self) ) return null;
  if ( actor.token?.parent === scene ) return actor.token;              // Unlinked token's own actor.
  return scene.tokens.find(t => t.actor === actor || (t.actorLink && (t.actorId === actor.id))) ?? null;
}

/**
 * Read the creature's own conditions once per turn.
 * @param {Actor5e} actor
 * @param {Scene} scene
 * @returns {object}
 */
export function readSelf(actor, scene) {
  const has = s => actor.statuses.has(s);
  const modern = isModern();
  const cantAct = NO_ACTIONS.find(has) ?? null;
  return {
    modern,
    cantAct,                                        // The condition that stops it acting, or null.
    prone: has("prone"),
    blinded: has("blinded"),
    invisible: has("invisible"),
    restrained: has("restrained"),
    // dnd5e's own attack disadvantage (poisoned, 2014 exhaustion 3+): counted when estimating odds only.
    systemDisadvantage: !!actor.hasConditionEffect?.("attackDisadvantage"),
    frightenedBy: conditionSources(actor, "frightened", scene),   // [] = not frightened, null = unknown source.
    charmedBy: conditionSources(actor, "charmed", scene),
    // 2024 only: grappled creatures attack anyone but the grappler at disadvantage.
    grappledBy: modern ? conditionSources(actor, "grappled", scene) : []
  };
}

/**
 * Advantage and disadvantage on one attack, and whether a hit would be an automatic critical.
 * @param {object} self        From readSelf (plus `standing`: true if it stands up this turn).
 * @param {object} enemy       A snapshot enemy (its actor's statuses are read here).
 * @param {number} distance    Feet between them.
 * @param {object} context
 * @param {boolean} context.rangedDisadvantage   Long range, or an enemy next to the attacker (actions.attackMode).
 * @param {boolean} context.fearInSight          A known source of fear is in sight from where it attacks.
 * @param {boolean} context.enemySeesInvisible   The target has truesight or blindsight.
 * @param {boolean} context.ranged               A ranged or thrown attack (for the prone house rule).
 * @returns {{advantage: boolean, disadvantage: boolean, ours: {advantage: boolean, disadvantage: boolean},
 *            autoCrit: boolean, edge: number, why: string[]}}
 *   `ours` leaves out what dnd5e adds by itself (pass only these into the roll); `edge` is the net result for
 *   estimating odds: 1 advantage, -1 disadvantage, 0 straight roll.
 */
export function attackEdge(self, enemy, distance, { rangedDisadvantage=false, fearInSight=false, enemySeesInvisible=false,
  ranged=false }={}) {
  // A character at 0 HP is unconscious by the rules even when dnd5e shows no status for it, and an unconscious
  // creature is also prone (both rule sets), so ranged attacks from beyond 5 ft lose the advantage again.
  const has = s => enemy.actor.statuses.has(s);
  const unconscious = has("unconscious") || !!enemy.downed;
  const target = s => (s === "unconscious") ? unconscious : (has(s) || ((s === "prone") && unconscious));
  const why = [];
  let adv = false;
  let dis = false;
  const giveDis = (cond, label) => { if ( cond ) { dis = true; why.push(label); } };
  const giveAdv = (cond, label) => { if ( cond ) { adv = true; why.push(label); } };

  giveDis(rangedDisadvantage, "range");
  giveDis(self.blinded, "blinded");
  giveDis(!self.blinded && !!enemy.unseen, "can't see it (dark)");
  // Rules (both versions): attacking a creature that can't see you has advantage. If neither can see the other,
  // advantage and disadvantage cancel out: a straight roll.
  giveAdv(!!enemy.cantSeeUs, "it can't see us (dark)");
  giveDis(self.prone && !self.standing, "prone");
  giveDis(self.restrained, "restrained");
  giveDis(fearInSight || (self.frightenedBy === null), "frightened");
  const grappler = self.grappledBy;
  giveDis((grappler === null) ? false : (grappler.length > 0) && !grappler.some(t => t.id === enemy.id), "grappled");
  giveAdv(self.invisible && !enemySeesInvisible, "invisible");

  giveAdv(["blinded", "paralyzed", "petrified", "restrained", "stunned", "unconscious"].some(target), "target");
  if ( target("prone") ) {
    // Rules as written (both versions): advantage within 5 ft, disadvantage further away, for any attack. Some
    // tables give every ranged attack against a prone target disadvantage; that's the "proneRanged" setting.
    const houseRule = ranged && game.settings.get("npc-autopilot", "proneRangedDisadvantage");
    if ( (distance <= 5) && !houseRule ) giveAdv(true, "target prone");
    else giveDis(true, "target prone");
  }
  giveDis(target("dodging"), "target dodging");

  const ours = { advantage: adv, disadvantage: dis };
  const totalDis = dis || self.systemDisadvantage;
  return {
    advantage: adv, disadvantage: totalDis, ours,
    autoCrit: (distance <= 5) && (target("paralyzed") || target("unconscious")),
    edge: (adv && !totalDis) ? 1 : ((totalDis && !adv) ? -1 : 0),
    why
  };
}

/**
 * Does the target have a sense that sees invisible creatures (truesight, blindsight)?
 * @param {Actor5e} actor
 */
export function seesInvisible(actor) {
  const senses = actor?.system.attributes?.senses?.ranges ?? actor?.system.attributes?.senses ?? {};
  return (Number(senses.truesight) > 0) || (Number(senses.blindsight) > 0);
}
