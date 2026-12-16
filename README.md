# NPC Autopilot

A Foundry VTT module for the dnd5e system that plays NPC turns in combat, so the GM only runs the creatures that matter.

- **Foundry:** v14 (verified 14.370) · **System:** dnd5e 6.1.1 · **No Midi QOL needed.**
- **Stage 1 (this release):** melee attackers. The NPC picks the nearest enemy it can see (measured along the path it would walk, round walls), moves, and attacks with its best single melee attack.

## Using it

1. **Turn it on for the scene:** the robot button in the left-hand token controls, or **Ctrl+Alt+N**. It starts off on every scene. Turning it off mid-turn stops at once.
2. **Set each NPC:** right-click the token, press the robot on the Token HUD, and choose a mode:
   - **Off:** you play it.
   - **Confirm:** a card only GMs see shows the plan; press **Play it**, **Change target**, **I'll play this turn** or **Skip turn**.
   - **Auto:** it plays straight away and logs what it did.
3. If you move the token or use one of its attacks yourself during its turn, the autopilot leaves that turn to you.

Players always roll their own saving throws; the module never rolls one for them. It never plays a creature a player owns.

## Settings (Configure Settings → NPC Autopilot)

| Setting | Default | What it does |
| --- | --- | --- |
| Default mode for hostile tokens | Off | Mode for hostile NPCs you haven't set yourself |
| Pause between steps (ms) | 700 | Time between move, attack, damage and end of turn |
| Log Auto turns in chat | On | GM-only card after each Auto turn |
| Roll NPC dice digitally | On | If you use manual dice entry, the autopilot's own rolls skip it (your dice setting isn't changed) |
| Apply damage on a hit | On | Off: the damage card waits for you to apply it |

Critical hits use dnd5e's own rules, so the autopilot crits the same way your players do. To change how crits are
rolled, use **Game Settings → Configure Settings → D&D Fifth Edition → Combat Configuration → Critical Damage**:
"Maximize Dice" adds the extra dice at their maximum instead of rolling them, and "Multiply Modifiers" adds the
flat bonus again. With both on, a 1d8 + 1 crit becomes 1d8 + 8 + 2.
