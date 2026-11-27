'use client';

import { useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { screenFor } from '@/lib/v1/client';
import { Loading, useV1 } from '../ui';

/** Opening a project goes to the screen it is on; a finished one goes straight to review. */
export default function V1Entry() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const v1 = useV1(id);
  useEffect(() => { if (v1.state) router.replace(`/v1/${id}/${screenFor(v1.state)}`); }, [v1.state, id, router]);
  return <Loading v1={v1} />;
}
