function formatBytes(bytes) {
  if (bytes < 1024) return bytes.toFixed(1) + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}

export function describeSize(bytes) {
  return formatBytes(bytes) + " bytes of report data";
}
