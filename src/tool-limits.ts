export const maxToolCallIdLength = 256;
export const maxToolsPerScope = 1000;

export function validToolCallId(id: unknown): id is string {
  return typeof id === "string" && id.length <= maxToolCallIdLength;
}
