/**
 * A preview of an area plan on the canvas, while its Confirm card waits for the GM: the template's shape where it
 * will go, and (if it moves first) the square it will stand on. Nothing is created in the scene: it's a drawing on
 * this GM's screen only, gone as soon as the card is played, changed or skipped.
 *
 * The shape is Foundry's own (the same RegionShape data the real template will have, drawn from its polygons), so
 * what you see is exactly what will be placed.
 */
import { MODULE_ID, FLAGS } from "./constants.js";

/** The one preview on screen: {messageId, graphics}. */
let current = null;

/**
 * Show (or refresh) the preview for a card, or remove it once the card is no longer waiting.
 * Called each time Foundry draws a card (renderChatMessageHTML).
 * @param {ChatMessage} message
 */
export function updateAreaPreview(message) {
  const card = message.getFlag(MODULE_ID, FLAGS.CARD);
  if ( !card ) return;
  const wanted = game.user.isGM && (card.status === "pending") && (card.plan?.kind === "area")
    && (card.plan.sceneId === canvas.scene?.id) && card.plan.area?.region;
  if ( !wanted ) {
    if ( current?.messageId === message.id ) clearAreaPreview();
    return;
  }
  // Only the newest waiting card is previewed.
  if ( current && (current.messageId !== message.id) ) {
    const other = game.messages.get(current.messageId);
    if ( other && (other.timestamp > message.timestamp) ) return;
  }
  drawPreview(message.id, card.plan);
}

/** Remove the preview from the canvas. */
export function clearAreaPreview() {
  if ( !current ) return;
  current.graphics.destroy({ children: true });
  current = null;
}

/**
 * Draw the plan's area (and where it'll stand) on the interface layer.
 * @param {string} messageId
 * @param {object} plan
 */
function drawPreview(messageId, plan) {
  clearAreaPreview();
  if ( !canvas.ready || !canvas.interface ) return;
  const color = Number(game.user.color ?? 0xff6400);
  const g = new PIXI.Graphics();
  g.eventMode = "none";

  // The template: Foundry's own shape, built from the plan's region shape data without saving anything.
  try {
    const region = new CONFIG.Region.documentClass({ name: "npc-autopilot preview", shapes: [plan.area.region] },
      { parent: canvas.scene });
    for ( const poly of region.shapes[0].polygons ?? [] ) {
      g.lineStyle({ width: 3, color, alpha: 0.9 });
      g.beginFill(color, 0.2);
      g.drawPolygon(poly.points);
      g.endFill();
    }
  } catch ( err ) {
    console.warn("NPC Autopilot | Couldn't draw the area preview", err);
  }

  // Where it will stand, if it moves first: an outline of its space there.
  const token = canvas.scene.tokens.get(plan.tokenId);
  const at = plan.area.standAt;
  if ( token && at && ((at.x !== token.x) || (at.y !== token.y)) ) {
    const { width, height } = token.getSize?.() ?? { width: token.width * canvas.grid.size, height: token.height * canvas.grid.size };
    g.lineStyle({ width: 3, color, alpha: 0.9 });
    g.drawRect(at.x, at.y, width, height);
  }

  canvas.interface.addChild(g);
  current = { messageId, graphics: g };
}
