import { useEffect, useState } from 'react';

// Scope every response to the exact workspace/file request that started it.
export function useProjectResource<T>(key: string, load: () => Promise<T>) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    load().then(
      data => { if (active) setResult({ key, data }); },
      err => { if (active) setResult({ key, error: err instanceof Error ? err.message : 'Could not load data.' }); },
    );
    return () => { active = false; };
  }, [key]);
  return result?.key === key ? result : { key };
}
