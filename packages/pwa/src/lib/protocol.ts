// Type-only imports from @teacode/protocol so zod is never bundled into the PWA.
export type {
  AccessLevel,
  AuthHelloResult,
  Author,
  ChatSection,
  ClientKind,
  DaemonEvent,
  DeliveryState,
  FileRef,
  FileSearchHit,
  FileSearchResult,
  MacroInfo,
  MediaAttachment,
  MediaAttachmentInput,
  MediaKind,
  Mention,
  ModelInfo,
  PermissionOption,
  PermissionRequest,
  Principal,
  RpcMethodName,
  RpcRequest,
  RpcResponse,
  ScheduledMessage,
  ScheduleState,
  ScheduleTrigger,
  SessionAgentKind,
  SessionAgentSummary,
  SessionDetail,
  SessionSummary,
  SubagentDetail,
  SubagentStatus,
  ToolRunInfo,
  ToolRunStatus,
  TurnInfo,
  UserMessage,
} from "@teacode/protocol";

export const RPC_ERROR_CODES = {
  unauthenticated: -32001,
  forbidden: -32003,
  rateLimited: -32029,
} as const;

export const WS_CLOSE_CODES = {
  unauthenticated: 4401,
  accessRevoked: 4403,
} as const;
