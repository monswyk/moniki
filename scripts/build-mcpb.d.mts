export function bundleBridge(): string;
export function extensionFiles(): Record<string, Buffer>;
export function packExtension(outFile: string): { outFile: string; files: string[] };
