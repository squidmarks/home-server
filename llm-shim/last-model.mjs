// Remembering which model the card last held, so a restart does not leave the
// box with no model at all.
//
// After a reboot nothing is loaded: the engines are switched on demand, and a
// container stopped by a switch stays stopped (`unless-stopped` honours a manual
// stop across reboots). The first request then met "no local inference engine
// is running" and waited for someone to open the admin page. The shim instead
// loads the model it last saw resident.
//
// What is remembered is the REGISTRY id, never an engine name or a path. It goes
// back through modelFor() on the way in, so a state file edited by hand, or left
// by an older registry, can only ever name a model we serve -- and the id is
// then turned into the fixed switch key the same way an admin request is.

import fs from "node:fs";
import path from "node:path";
import { modelFor } from "./models.mjs";

/** The registry id saved in `file`, or null if it is missing, unreadable or no longer ours. */
export function readLastModel(file) {
  try {
    return modelFor(JSON.parse(fs.readFileSync(file, "utf8"))?.model)?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Save the id. Written to a temp name and renamed, so a power cut mid-write
 * cannot leave half a file that reads as "no model". Returns false rather than
 * throwing: failing to remember must never take the proxy down.
 */
export function writeLastModel(file, id) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ model: id, at: new Date().toISOString() }) + "\n");
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure: should the shim load the remembered model now, and which?
 *
 * Only when the card is genuinely empty. An engine that is up is left alone, and
 * so is one that is still starting (a container docker brought back at boot
 * answers nothing for minutes while it loads; replacing it would throw that work
 * away). A switch already under way is never doubled.
 */
export function autoloadTarget({ last, switching, engineUp, engineStarting }) {
  if (!last) return null;
  if (switching && !switching.finishedAt) return null;
  if (engineUp || engineStarting) return null;
  return modelFor(last)?.id ?? null;
}
