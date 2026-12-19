export function offlineResourceUrl(file: { account: string; digest: string }) {
  return "/api/backup?" + new URLSearchParams({ resource: file.digest, account: file.account });
}

export async function backupRequest<T>(account: string, data: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/backup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Backup-Account": account,
    },
    body: JSON.stringify(data),
    signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "备份操作失败");
  return result;
}
