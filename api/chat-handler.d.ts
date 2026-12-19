export function handleChatRequest(
  req: unknown,
  res: unknown,
  options: {
    readBody: () => unknown | Promise<unknown>;
    isSecure: () => boolean;
  },
): Promise<void>;
