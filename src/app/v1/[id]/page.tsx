'use client';

import { useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { screenFor } from '@/lib/v1/client';
import { Loading, useV1 } from '../ui';

/** Opening a project goes to the screen it is on. A project made before this flow never had a planning step, so past Scene 1 it opens on its scenes. */
export default function V1Entry() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const v1 = useV1(id);
  useEffect(() => {
    if (!v1.state || !v1.progress) return;
    const screen = screenFor(v1.state);
    const neverPlanned = !v1.progress.tasks.some((t) => t.key === 'task:plan_remaining:');
    router.replace(`/v1/${id}/${screen === 'progress' && neverPlanned ? 'scenes' : screen}`);
  }, [v1.state, v1.progress, id, router]);
  return <Loading v1={v1} />;
}
