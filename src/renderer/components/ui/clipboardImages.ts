import { blobToDataUrl } from '../../../shared/ai-engine';

/** Synchronously extracts image File objects from a ClipboardEvent or DragEvent DataTransfer. */
export function pickImageFilesFromDataTransfer(dt: DataTransfer | null | undefined, max = 4): File[] {
  if (!dt) return [];
  const files: File[] = [];
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f && f.size > 0) files.push(f);
      }
    }
  }
  if (!files.length && dt.files && dt.files.length > 0) {
    for (const f of Array.from(dt.files)) {
      if (f.type.startsWith('image/') && f.size > 0) files.push(f);
    }
  }
  return files.slice(0, max);
}

/** Converts image File list into deduplicated DataURLs appended onto existing images. */
export async function filesToAppendedDataUrls(
  prev: string[],
  files: File[],
  max = 4,
): Promise<string[]> {
  if (!files.length) return prev;
  const incoming = await Promise.all(files.slice(0, max).map(blobToDataUrl));
  return appendUniqueDataUrls(prev, incoming, max);
}

export function appendUniqueDataUrls(prev: string[], incoming: string[], max = 4): string[] {
  const out = [...prev];
  for (const url of incoming) {
    if (!url || out.includes(url)) continue;
    out.push(url);
    if (out.length >= max) break;
  }
  return out;
}
