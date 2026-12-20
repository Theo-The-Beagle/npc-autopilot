# NPC Autopilot

A Foundry VTT module for the dnd5e system that plays NPC turns in combat, so the GM only runs the creatures that matter.

- **Foundry:** v14 (verified 14.370) · **System:** dnd5e 6.1.1 · **No Midi QOL needed.**
- **Stage 2 (this release):** Multiattack, ranged and thrown attacks, keeping distance, opportunity-attack avoidance (Disengage when it's worth it), Intelligence bands, tactics profiles and conditions.

## How it decides

It tries every space it could move to, every enemy it can see and every way it can attack (each Multiattack routine,
or a single attack), and scores each: expected damage (chance to hit × average damage), plus bonuses for finishing a
target off, hurt targets (Int 6+) and spellcasters or concentrating enemies (Int 12+), minus the damage it expects
from opportunity attacks and, for profiles that keep away, from ending where enemies can reach it. The best score is
the plan; **Next option** on the card shows the next best.

- **Intelligence:** 1–5 goes for the nearest enemy and doesn't reposition. 6–11 picks the weakest target, avoids
  opportunity attacks and pulls back when badly hurt. 12+ also goes for casters and concentration.
- **Morale:** it pulls back when badly hurt (below its tactics profile's threshold), or when half or more of its side is
  down and it's at half HP or below. To pick the number yourself, set **Runs when this many of its side are down** in
  the robot dialog (select the whole group first): once that many are down it runs, however healthy it is. Animals run too; mindless creatures (undead, constructs, oozes and plants with
  Int 5 or less) and tokens set to **Fights to the death** never do. With **Surrender when cornered** on, an NPC with
  Int 6+ that can't get away surrenders: it takes no more turns and no autopilot attacks it, until you untick
  **Surrendered** in its robot dialog.
- **Legendary actions** (setting, off by default): at the end of each other creature's turn, a creature on Confirm or
  Auto takes one legendary action that attacks, casts a damaging spell or makes creatures save (a dragon's tail and
  wing attacks, Pounce, Fiery Rays). It weighs each option per action it costs while it has plenty of chances left
  before its own turn. On Confirm a card asks first (**Play it**, **Next option**, **Change target**, **Not now**)
  and the next turn waits for it. Detect, Command and the like are left to you.
- **Legendary resistance** (setting, off by default): when a creature on Confirm or Auto fails a save, it weighs
  whether to succeed instead. It resists effects and conditions, damage that would drop it to 0 HP, and (with two or
  more uses left) damage worth a quarter of its HP or concentration. Auto decides and says so in chat; Confirm, or a
  save it can't read, gets a card with its advice and **Resist** / **Accept the failure**.
- **Tactics profile** (Token HUD robot): Automatic (Archer if its best attack is ranged, otherwise Brute), Brute,
  Skirmisher, Archer, Caster, Guardian or Coward. Profiles only change the weights.
- **Multiattack** is read from the feature's text, 2014 and 2024 wording alike. If it can't be read, the NPC makes its
  best single attack and the card says so.
- **Ranged attacks** get disadvantage at long range and with an enemy next to the attacker; it won't throw more
  weapons than it carries.
- **Conditions** follow the world's dnd5e rules version (2014 or 2024): prone NPCs stand up (half their speed);
  frightened ones won't move closer to the source (if the module can't tell the source, they stay put and the card
  says so); charmed ones never attack their charmer (unknown charmer: the turn is yours); stunned, paralyzed,
  asleep and other creatures that can't act hand the turn to you with a card. Advantage and disadvantage from both
  creatures' conditions are applied, and hits on paralyzed or unconscious creatures within 5 ft are critical.
- **Healing:** spells, potions and features that heal (Cure Wounds, Healing Word, Second Wind) are weighed against
  attacking. Healing counts only up to the hit points missing, and more when the creature is at half HP or below.
  Healing that takes a bonus action is added on top of the attack when someone it can reach is at half HP or below
  (never alongside a levelled spell from the action). Int 1–5 creatures only heal themselves; 2014 healing spells
  that say so skip undead and constructs. Player characters get the same in their suggested turn.
- **Going back a turn** in the tracker never replays an NPC that already had its turn that round, and **pausing the
  game** holds the autopilot until you unpause.

## Using it

1. **Turn it on for the scene:** the robot button in the left-hand token controls, or **Ctrl+Alt+N**. It starts off on every scene. Turning it off mid-turn stops at once.
2. **Set each NPC:** right-click the token, press the robot on the Token HUD, and choose a mode:
   - **Off:** you play it.
   - **Confirm:** a card only GMs see shows the plan; press **Play it**, **Next option**, **Change target**, **I'll play this turn** or **Skip turn**.
   - **Auto:** it plays straight away and logs what it did.
3. If you move the token or use one of its attacks yourself during its turn, the autopilot leaves that turn to you.

Players always roll their own saving throws; the module never rolls one for them. It never plays a creature a player
owns, unless you switch on **Autopilot for player characters** (below).

## Player options

At the start of a player character's turn, a window opens for its player (and the GM) showing what it can do right
now: movement left, attacks with to-hit, damage and range and which visible enemies are in reach (with advantage or
disadvantage), spells it can cast with the slots left, bonus actions, reactions, limited uses, and the standard
actions for your rules version, linked to their rules. Conditions are explained and grey out what can't be done.
Clicking an option opens dnd5e's normal dialog and the player rolls. It never shows an enemy's AC or HP.
Open or close it any time with the list button in the token controls or **Ctrl+Alt+O**.

- **Suggested turn** (off by default): the turn the autopilot would take for the character, at the top of the window.
- **Autopilot for player characters** (off by default): for absent players or characters you run. A GM-only
  **Run this turn** button in the window plays the turn like an NPC on Auto, and the robot on the Token HUD can set a
  character to Confirm or Auto each turn. Players still roll their saves; at 0 HP the turn is always the player's.

## Actions, bonus actions and reactions

With "Track actions, bonus actions and reactions" on, the module counts what each creature in a combat has used
this turn, player characters and NPCs alike:

- Anything used from the sheet, a chat card, the options window or the autopilot spends its action, bonus action or
  reaction, going by the activity's activation. An action used outside the creature's own turn (an opportunity attack,
  a readied action) spends its reaction instead.
- The Attack action covers all its attacks: the first weapon attack spends the action, and Extra Attack or Multiattack
  leaves the right number of attacks open before another action is spent. Spell attacks are not weapon attacks.
- Action Surge adds an action that turn; a Haste effect adds one each turn. Legendary actions have their own count.
- Everything comes back at the start of the creature's own turn.
- Pips at the top of the options window show what's left. Click a pip to fix the count by hand, + and − for one more or
  fewer this turn, and "Per turn" for how many the character usually gets (1 each unless changed).

## Reaction pause

With "Pause for player reactions" set to Attacks (or Attacks and spells), the autopilot stops when a creature the GM
runs hits a character (after the attack roll, before damage), after its damage lands, or (with Attacks and spells)
just before it casts a spell. The GM gets a card listing the characters who can react and the reactions they could
really use right now:

- a spell must be prepared and have a slot left; a feature must have a use left; the character must be in range;
- "Self" reactions (Shield, Uncanny Dodge, Parry) only for the character who was hit;
- Counterspell only before a spell; Hellish Rebuke and other "when you take damage" reactions only after damage, for
  the characters who took it; the rest on the hit;
- **Sentinel** (2014 or 2024, as Plutonium imports it): when a creature within 5 ft of the character hits someone else,
  an attack with each of the character's melee weapons, marked "hits back".

Each reaction is a button that targets the right creature (the attacker or caster, unless the reaction is Self) and
uses it (dnd5e's usual dialog; the slot and the reaction are spent; damage rolls from its chat card as normal). The
player sees the same choice at the top of their options window, which opens by itself, with **Don't react**: once
everyone listed has passed, the turn goes on by itself. The card shows who used what and who passed. The GM presses:

- **Pass / Continue**: nobody reacts, or the reaction only hits back (Sentinel, Hellish Rebuke).
- **Blocked**: the attack misses (Shield, a parry), or the spell is countered: it isn't cast and no slot is spent.
- **Half damage** (attacks): Uncanny Dodge and the like.

It only pauses when some character could react (and, with action tracking on, still has their reaction). Save spells
and breath weapons don't pause on the hit: the save decides.

## AI brain (optional)

Set a creature's **Brain** to **AI** in its robot dialog (Token HUD), and give it a **Personality** if you like ("Cruel
goblin boss: bullies the weak, runs when it goes badly"). On its turn the autopilot works out every option it really
has, the same list behind Next option: each target and way of attacking, area spells, heals, pulling back, or which
enemy to head for. Then it asks a language model to pick one, in character. The model sees what the creature
knows: its own health, the enemies it can see (how hurt they look, how far, casting or concentrating) and its allies.
It never sees exact enemy HP or AC. Pulling back is on its list (last) for creatures that can flee (not mindless, not
"Fights to the death") when an enemy could reach it next turn and the retreat gets it a real distance, so a cowardly personality can run before the morale rules would make it.

The model can only pick from the list, so whatever it picks is a legal turn, built by the planner as usual. The card
shows **Chosen by the AI**, with its reason and any line the creature says. With **Creatures speak their AI lines** on,
the creature says that line in chat with a speech bubble, for everyone. If the model can't be used (no server set up,
no answer within the timeout, an error, or an answer that isn't one of the options), the rules choose instead and the
card says why. Confirm mode is a good idea with the AI.

**Setting it up:** Configure Settings → NPC Autopilot → **Set up the AI brain** (GM only). Any server that speaks the
OpenAI chat format works: LiteLLM, OpenAI, OpenRouter, or a model on your own computer with Ollama or LM Studio.

- **Server address:** for example `https://litellm.example.com`, `https://api.openai.com`, `https://openrouter.ai/api/v1`,
  or `http://localhost:11434` (Ollama). The autopilot adds `/v1/chat/completions`.
- **Model:** the model's name on that server.
- **API key:** kept in this browser only, never in the world, so players never receive it. Enter it on each computer
  you run the game from. Leave it empty for servers that need none.
- **Timeout:** how long to wait for an answer (default 10 seconds).
- **Test the connection** sends a tiny request and says whether a good answer came back.

**Ollama on the same computer as Foundry (free, no key):** install a model (`ollama pull qwen2.5:7b` answers in under a
second on an 8 GB graphics card), then set the Windows user environment variables `OLLAMA_ORIGINS` to your Foundry
address (for example `https://foundry.example.com`) and `OLLAMA_KEEP_ALIVE` to `2h`, and restart Ollama. Server
address `http://localhost:11434`, model `qwen2.5:7b`, timeout 20. This only works while the GM's browser is on that
computer. The model is loaded when a combat with an AI creature starts, so the first turn isn't slow. "Thinking"
models (DeepSeek R1, Qwen 3) work, but are much slower.

To use it from other computers too, put Ollama on a public address with a Cloudflare Tunnel (service
`http://localhost:11434`, HTTP Host Header `localhost:11434`), and lock it as below.

**Locking the server with Cloudflare Access:** without a lock, anyone who finds the address can use your server.
1. Zero Trust → Access → Service auth → Service Tokens → **Create Service Token**. Copy the client ID and client
   secret (the secret is shown once).
2. Access → Applications → **Add an application** → Self-hosted, with your AI address (for example
   `ai.example.com`). Add a policy with the action **Service Auth** and the rule **Service Token** = the token from step 1.
3. In the application's advanced settings: turn on **Bypass OPTIONS requests to origin** (the browser's CORS check
   must reach the server), and set the service token header name to **Authorization**.
4. In Foundry, AI brain settings: paste the client ID and client secret, Save, and Test the connection.

The request is sent from the GM's browser, so the server must allow requests from your Foundry page (CORS). LiteLLM
and OpenRouter do; for Ollama, set `OLLAMA_ORIGINS` to your Foundry address. If Foundry is on https, the server must be
https too, unless it's on the same computer (localhost).

## Patrols

Out of combat, an NPC can walk a route or wander, and react when it sees a player character.

1. Turn on **Patrols** in the module settings, and the robot toggle for the scene.
2. Draw the route with Foundry's **polygon** drawing tool. Give it text to name it ("Gate patrol"). An open route is
   walked to the end and back; a closed one (ending where it started) goes round and round.
3. In the token's robot dialog, under **Out of combat**: *Follows a route* (pick the route) or *Wanders nearby*
   (within a radius of where it first wakes). Choose what happens **when it sees a player character**:
   - **Raise the alarm:** it stops, the GM gets a whispered message and a ping on the map.
   - **Start combat:** a combat is set up with it, the other patrols and hostile creatures within the join distance,
     and the party members nearby. Initiative is rolled for the patrol's side only; players roll their own, then the
     GM begins the combat.
   Either way the game pauses (setting), and the token is marked **Has spotted someone (stopped)** until you clear it
   in the robot dialog. Copies of a token share its route and its choice.

What a patrol sees: player characters within its sight range (the token's own vision range if set, else the
"sight range" setting), with no sight-blocking wall between, and not invisible to it. Hidden tokens aren't seen.

Patrols only run on the GM screen that runs the autopilot (Main GM login, else the active GM), on the scene the GM is viewing, never during a combat on that scene and
never while the game is paused. A patrol only moves while a player character is within the wake distance (default
120 ft), so maps with hundreds of NPCs stay fast. Patrols never use the AI brain.

## Light zones and light spells

**Painting light (GM):** in the **Lighting** controls there are four new buttons.
- **Bright**, **Dim** and **Darkness**: press one, then draw the area (it switches to the Region rectangle tool; pick
  another region shape if you like). The area becomes a light zone that everyone sees on the map.
- **Whole map**: the light everywhere that has no zone (bright, dim or darkness), and a box to remove every zone. With
  the Scene States module active on a scene with several levels, you can set it for the level you're viewing only.

The first time, the scene's global light is switched on and set to light only bright and dim areas, so darkness zones
are dark unless a light source or darkvision shows them. Where zones overlap, the one painted last wins (paint a
dark cellar inside a bright hall, or a lit room inside darkness). Zones are ordinary Regions: move, resize or delete
them on the Regions layer; a moved zone keeps the gaps it cut in older ones, so repaint it instead.

**Light affects what creatures see** (setting, on by default): patrols and the combat autopilot only see creatures in
bright or dim light; in darkness only with darkvision (or blindsight, truesight) in range; in magical darkness only with
blindsight, truesight or Devil's Sight. A creature that can't see an enemy because of the dark still knows where it is
(unless it hid) and attacks it at disadvantage; one that the target can't see attacks with advantage, and when
neither can see the other the two cancel out. A patrol doesn't spot a player character it can't see.

**Spells change the light** (setting, on by default): when cast, Darkness makes magical darkness on its area; Daylight
makes bright light 60 ft and dim 60 ft more, and removes overlapping Darkness of 3rd level or lower; Light gives the
targeted token (or the caster) bright light 20 ft and dim 20 ft more. Add your own in **More light spells**, e.g.
`Continual Flame: bright 20, dim 20; Shadow Blade: darkness 10`. The light goes when the spell's area is removed, when
concentration ends, or when its duration has passed in game time.

## Settings (Configure Settings → NPC Autopilot)

| Setting | Default | What it does |
| --- | --- | --- |
| Default mode for hostile tokens | Off | Mode for hostile NPCs you haven't set yourself |
| Main GM login | Any | Which GM login runs the autopilot when more than one GM is connected. The one you pick always runs it while it's connected, so a second GM window left in a background tab (where the browser slows its timers) can't stall NPC turns. Open that login in one window only |
| Linked tokens share robot settings | On | For named characters (tokens linked to their actor): saving the robot dialog also saves Mode, Tactics, Fights to the death, the flee count, Brain and Personality on the actor's prototype token and its tokens on other scenes, so re-placing the token or using it on another map keeps them. Patrols and Surrendered stay per token |
| Pause between steps (ms) | 700 | Time between move, attack, damage and end of turn |
| Log Auto turns in chat | On | GM-only card after each Auto turn |
| Roll NPC dice digitally | On | If you use manual dice entry, the autopilot's own rolls skip it (your dice setting isn't changed) |
| Apply damage on a hit | On | Off: the damage card waits for you to apply it |
| Player options | On | The "what can I do" window at the start of a player character's turn |
| Player options: suggested turn | Off | Show the autopilot's suggested turn in that window: to the GM only, or to the player too |
| Autopilot for player characters | Off | Let the GM run a player character's turn (Run this turn, or Confirm/Auto on its token) |
| Ranged attacks against prone targets: always disadvantage | Off | House rule. Off follows the rules: advantage within 5 ft, disadvantage further away |
| Legendary resistance | Off | On: creatures on Confirm or Auto decide (or ask) whether to use Legendary Resistance on a failed save |
| Track actions, bonus actions and reactions | Off | Counts what each creature has used this turn and shows pips in the options window |
| Pause for player reactions | Off | Attacks, or attacks and spells: a GM card before an autopiloted hit or spell lands |
| Creatures speak their AI lines | Off | The AI brain's line for a creature is posted in chat as that creature, with a speech bubble |
| Set up the AI brain (menu) | none | Server address, model, timeout and API key (key kept in the GM's browser only) |
| Legendary actions | Off | On: creatures on Confirm or Auto take one legendary action at the end of other creatures' turns |
| Surrender when cornered | Off | On: an NPC (Int 6+) that wants to flee but can't get away surrenders instead of fighting on |
| Light affects what creatures see | On | Darkness, dim light and magical darkness limit what patrols and the autopilot see |
| Spells change the light | On | Darkness, Daylight, Light and your own list add their light or darkness when cast |
| More light spells | none | Your own light spells: `Name: bright 20, dim 20; Other: darkness 10` |
| Patrols | Off | Out of combat, NPCs set to patrol walk their route or wander, and react when they see a player character |
| Patrols: seconds between steps / feet per step | 2 / 10 | How often and how far patrols walk |
| Patrols: wake distance (ft) | 120 | A patrol only moves while a player character is this close |
| Patrols: sight range (ft) | 60 | How far a patrol sees, unless its token has its own vision range |
| Patrols: join distance (ft) | 60 | Who joins a combat a patrol starts |
| Patrols: pause when one spots someone | On | Pause the game so you can take over |
| Attack downed characters | Off | On: NPCs may attack characters at 0 HP; each hit adds a failed death save (two on a crit) and damage of at least their HP maximum kills them |

Critical hits use dnd5e's own rules, so the autopilot crits the same way your players do. To change how crits are
rolled, use **Game Settings → Configure Settings → D&D Fifth Edition → Combat Configuration → Critical Damage**:
"Maximize Dice" adds the extra dice at their maximum instead of rolling them, and "Multiply Modifiers" adds the
flat bonus again. With both on, a 1d8 + 1 crit becomes 1d8 + 8 + 2.
