import { computed, signal } from "@preact/signals";
import type { DiscordConfigureResult, DiscordStatus, ModelInfo } from "../lib/protocol.ts";
import { approvalsSheetOpen } from "./approvals.ts";
import { daemonIdentity, daemonSettings, devicesSheetOpen, isOwner, mcpSheetOpen, models, peers, rpc, runOnSheetOpen, showToast } from "./store.ts";

/** The Discord sheet (`/discord`). */
export const discordSheetOpen = signal<boolean>(false);
/** `discord.status`, once asked. */
export const discordStatus = signal<DiscordStatus | null>(null);
export const discordLoading = signal<boolean>(false);

/** Whether the bot is on: the status when we have it, else what `settings.get` said. */
export const discordEnabled = computed(() => discordStatus.value?.enabled ?? daemonSettings.value.discord?.enabled ?? false);

/** Whether a token is stored (the bot can be turned on without pasting it again). */
export const discordHasToken = computed(() => discordStatus.value?.hasToken ?? daemonSettings.value.discord?.hasToken ?? false);

/** A model's key in the guest list (`provider/id`, as the daemon writes it). */
export const guestModelKey = (m: Pick<ModelInfo, "provider" | "id">): string => `${m.provider}/${m.id}`;

/** The models that can take a turn (no setup placeholders, researcher or licensing profiles), as the daemon's chat models. */
export const chatModels = computed(() => models.value.filter((m) => !m.placeholder && m.role !== "researcher" && m.role !== "licensing"));

/**
 * The models everyone but the owner may use from Discord, the first being their
 * default: the list in effect (the owner's, else the daemon's default model).
 */
export const discordGuestModels = computed(() => discordStatus.value?.guestModels ?? daemonSettings.value.discord?.guestModels ?? []);

/** Saves the guest list (an empty one: the daemon's default model only). */
export async function setGuestModels(keys: string[]): Promise<void> {
  try {
    discordStatus.value = await rpc.call<DiscordStatus>("discord.guestModels.set", { models: keys });
  } catch (err) {
    showToast(err instanceof Error && err.message ? err.message : "Could not save the models.");
  }
}

/** The device that runs the bot, by name; null when this one does. */
export function discordHostName(status: DiscordStatus): string | null {
  if (status.isHost || !status.hostDeviceId) return null;
  return peers.value.find((p) => p.deviceId === status.hostDeviceId)?.name ?? "another device";
}

export function openDiscordSheet(): void {
  if (!isOwner.value) return;
  devicesSheetOpen.value = false;
  mcpSheetOpen.value = false;
  approvalsSheetOpen.value = false;
  runOnSheetOpen.value = false;
  discordSheetOpen.value = true;
  void loadDiscordStatus();
}

export function closeDiscordSheet(): void {
  discordSheetOpen.value = false;
}

export async function loadDiscordStatus(): Promise<void> {
  discordLoading.value = true;
  try {
    discordStatus.value = await rpc.call<DiscordStatus>("discord.status", {});
  } catch {
    // An older daemon: the sheet falls back to what settings.get said.
  } finally {
    discordLoading.value = false;
  }
}

/** Checks the token with Discord and makes this device the host. Resolves to the error to show, or null. */
export async function connectDiscord(token: string): Promise<string | null> {
  try {
    const res = await rpc.call<DiscordConfigureResult>("discord.configure", { token });
    discordStatus.value = {
      enabled: true,
      hasToken: true,
      running: true,
      isHost: true,
      hostDeviceId: daemonIdentity.value?.deviceId,
      botName: res.botName,
      applicationId: res.applicationId,
      installUrl: res.installUrl,
    };
    void loadDiscordStatus();
    return null;
  } catch (err) {
    return err instanceof Error && err.message ? err.message : "Could not connect to Discord.";
  }
}

/** Turns the bot back on with the stored token, here. Resolves to the error to show, or null. */
export async function enableDiscord(): Promise<string | null> {
  try {
    const res = await rpc.call<DiscordConfigureResult>("discord.enable", {});
    discordStatus.value = {
      enabled: true,
      hasToken: true,
      running: true,
      isHost: true,
      hostDeviceId: daemonIdentity.value?.deviceId,
      botName: res.botName,
      applicationId: res.applicationId,
      installUrl: res.installUrl,
    };
    void loadDiscordStatus();
    return null;
  } catch (err) {
    return err instanceof Error && err.message ? err.message : "Could not turn Discord on.";
  }
}

/** Removes the stored token; the sheet goes back to the setup form. */
export async function forgetDiscord(): Promise<void> {
  try {
    discordStatus.value = await rpc.call<DiscordStatus>("discord.forget", {});
  } catch (err) {
    showToast(err instanceof Error && err.message ? err.message : "Could not forget the token.");
  }
}

export async function disconnectDiscord(): Promise<void> {
  try {
    discordStatus.value = await rpc.call<DiscordStatus>("discord.disable", {});
  } catch (err) {
    showToast(err instanceof Error && err.message ? err.message : "Could not disconnect Discord.");
  }
}
