import { useCallback, useEffect, useRef, useState } from "react";
import { api, isActive } from "../api";
import type { Job, StartPayload } from "../types";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface UseJobsOptions {
  pollSelectedJob?: boolean;
}

export default function useJobs(options: UseJobsOptions = {}) {
  const { pollSelectedJob = true } = options;
  const [jobs, setJobs] = useState<Job[]>([]);
  const [serverToken, setServerToken] = useState(false);
  const [serverTokenIsBot, setServerTokenIsBot] = useState(false);
  const [tokenSource, setTokenSource] = useState<"env" | "stored" | "none">(
    "none"
  );
  const [serverOnline, setServerOnline] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pollNonce, setPollNonce] = useState(0);

  const mounted = useRef(true);
  const selectedRef = useRef<string | null>(null);
  const jobsSignatureRef = useRef<string>("");
  const jobSignatureRef = useRef<string>("");
  const hasActiveRef = useRef(false);

  const setJobIfChanged = useCallback((next: Job | null) => {
    const nextSig = next ? JSON.stringify(next) : "";
    if (nextSig !== jobSignatureRef.current) {
      jobSignatureRef.current = nextSig;
      setJob(next);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  const refresh = useCallback(async () => {
    try {
      const status = await api.status();
      if (!mounted.current) return;
      const nextJobs = status.jobs ?? [];
      const nextSig = JSON.stringify(nextJobs);
      if (nextSig !== jobsSignatureRef.current) {
        jobsSignatureRef.current = nextSig;
        setJobs(nextJobs);
      }
      hasActiveRef.current = nextJobs.some((item) => isActive(item.status));
      setServerToken(Boolean(status.server_token));
      setServerTokenIsBot(Boolean(status.server_token_is_bot));
      setTokenSource(status.token_source ?? "none");
      setServerOnline(true);
      setError(null);
      const selectedStillExists =
        selectedRef.current !== null &&
        nextJobs.some((item) => item.id === selectedRef.current);
      if (selectedRef.current && !selectedStillExists) {
        setSelectedId(null);
        setJobIfChanged(null);
      } else if (!selectedRef.current && nextJobs.length) {
        setSelectedId(nextJobs[0].id);
      }
    } catch (err) {
      if (mounted.current) {
        setServerOnline(false);
        setError(errorMessage(err));
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [setJobIfChanged]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const schedule = () => {
      if (cancelled || document.hidden) return;
      const delay = hasActiveRef.current ? 2000 : 10000;
      timer = setTimeout(async () => {
        await refresh();
        schedule();
      }, delay);
    };

    const onVisibility = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!document.hidden && !cancelled) {
        void refresh().finally(schedule);
      }
    };

    void refresh().finally(schedule);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    if (!selectedId) {
      setJobIfChanged(null);
      return undefined;
    }
    if (!pollSelectedJob) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = (delay: number) => {
      if (cancelled || document.hidden) return;
      timer = setTimeout(() => {
        void tick();
      }, delay);
    };

    const tick = async () => {
      if (cancelled || document.hidden) return;
      try {
        const data = await api.getJob(selectedId);
        if (cancelled) return;
        setJobIfChanged(data.job);
        if (data.job && isActive(data.job.status)) {
          schedule(1000);
        }
      } catch (err) {
        if (!cancelled) {
          if (errorMessage(err).toLowerCase().includes("job not found")) {
            setJobIfChanged(null);
            setSelectedId(null);
            return;
          }
          setError(errorMessage(err));
          schedule(2000);
        }
      }
    };

    const onVisibility = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!document.hidden && !cancelled) {
        void tick();
      }
    };

    if (!document.hidden) {
      void tick();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [selectedId, pollNonce, pollSelectedJob, setJobIfChanged]);

  const startJob = useCallback(
    async (payload: StartPayload): Promise<Job> => {
      setError(null);
      const data = await api.startJob(payload);
      setJobIfChanged(data.job);
      setSelectedId(data.job.id);
      await refresh();
      return data.job;
    },
    [refresh, setJobIfChanged]
  );

  const stopJob = useCallback(
    async (id: string): Promise<Job> => {
      const data = await api.stopJob(id);
      setJob((current) => {
        const next =
          current && current.id === id ? { ...current, ...data.job } : current;
        jobSignatureRef.current = next ? JSON.stringify(next) : "";
        return next;
      });
      await refresh();
      return data.job;
    },
    [refresh]
  );

  const resumeJob = useCallback(
    async (id: string, token: string, isBot: boolean): Promise<Job> => {
      const data = await api.resumeJob(id, token, isBot);
      setJob((current) => {
        const next =
          current && current.id === id ? { ...current, ...data.job } : data.job;
        jobSignatureRef.current = next ? JSON.stringify(next) : "";
        return next;
      });
      setPollNonce((value) => value + 1);
      await refresh();
      return data.job;
    },
    [refresh]
  );

  return {
    jobs,
    serverToken,
    serverTokenIsBot,
    tokenSource,
    serverOnline,
    job,
    selectedId,
    setSelectedId,
    startJob,
    stopJob,
    resumeJob,
    refresh,
    error,
    loading,
  };
}

export type UseJobs = ReturnType<typeof useJobs>;
