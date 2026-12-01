import { randomBytes } from "node:crypto";
import { z } from "zod";
import { callTelegram, TelegramApiError } from "../server/bot/telegram-api.js";
import { verifyFileSignature } from "../server/lib/telegram-auth.js";
import { HttpError, requireUser, route } from "./_lib/http.js";

const bodySchema = z.object({
  fileId: z.string().max(256),
  sig: z.string().max(64),
  kind: z.enum(["audio", "document"]).optional(),
  title: z.string().max(200).optional(),
});

/**
 * POST { fileId, sig, kind?, title? } → { id }
 * Prepares the audio file as a message the user can send to any chat with Telegram's own chat
 * picker (Mini App `shareMessage`). The file never leaves Telegram.
 */
export default route(["POST"], async (request) => {
  const user = requireUser(request);
  const body = bodySchema.safeParse(request.body);
  if (!body.success) {
    throw new HttpError(400, "Invalid request.");
  }
  const { fileId, sig, kind = "audio", title } = body.data;
  if (!verifyFileSignature(fileId, sig)) {
    throw new HttpError(400, "This track was not imported through this bot.", "foreign_tracks");
  }

  const id = randomBytes(12).toString("hex");
  const result =
    kind === "document"
      ? { type: "document", id, document_file_id: fileId, title: title?.trim() || "Audio" }
      : { type: "audio", id, audio_file_id: fileId };

  try {
    const prepared = await callTelegram<{ id: string }>("savePreparedInlineMessage", {
      user_id: user.id,
      result,
      allow_user_chats: true,
      allow_bot_chats: true,
      allow_group_chats: true,
      allow_channel_chats: true,
    });
    return { id: prepared.id };
  } catch (error) {
    if (error instanceof TelegramApiError) {
      console.warn(`[share] savePreparedInlineMessage failed: ${error.message}`);
      throw new HttpError(502, "Telegram couldn't prepare this track for sharing.", "share_failed");
    }
    throw error;
  }
});
