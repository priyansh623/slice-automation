'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { ProjectContext } from '@/contexts/ProjectContext';
import type { VideoProject } from '@/contexts/ProjectContext';
import LoadError from '@/components/LoadError';
import AppShell from '@/components/AppShell';

export default function ScreensLayout({ children }: { children: React.ReactNode }) {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<VideoProject | null>(null);

  const [loadFailed, setLoadFailed] = useState(false);

  const refreshProject = useCallback(async () => {
    if (!id) return;
    const res = await fetch(`/api/v1/video-projects/${id}?view=nav`).catch(() => null);
    if (!res?.ok) { setLoadFailed(true); return; }
    setLoadFailed(false);
    setProject(await res.json() as VideoProject);
  }, [id]);

  useEffect(() => { void refreshProject(); }, [refreshProject]);

  return (
    <ProjectContext.Provider value={{ project, refreshProject }}>
      {/* Only a first load that failed replaces the screen; a failed refresh keeps what is already shown. */}
      {loadFailed && !project ? <AppShell><LoadError message="The scenes could not be loaded." onRetry={() => { void refreshProject(); }} /></AppShell> : children}
    </ProjectContext.Provider>
  );
}
