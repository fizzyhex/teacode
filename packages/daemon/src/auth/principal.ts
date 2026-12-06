import { userInfo } from "node:os";
import type { Author } from "@teacode/protocol";

let cachedOwnerName: string | null = null;

/** The OS username of whoever runs the daemon. */
export function ownerName(): string {
  if (cachedOwnerName) return cachedOwnerName;
  try {
    cachedOwnerName = userInfo().username || "Owner";
  } catch {
    cachedOwnerName = process.env.USERNAME || process.env.USER || "Owner";
  }
  return cachedOwnerName;
}

export function ownerAuthor(): Author {
  return { id: "owner", kind: "owner", name: ownerName() };
}
