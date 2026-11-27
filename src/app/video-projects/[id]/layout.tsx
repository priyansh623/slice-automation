import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { videoProjects } from '@/db/schema.pg';

/** New-workflow projects open on the V1 screens. Every other project keeps these screens, unchanged. */
export default async function ProjectLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const id = parseInt((await params).id, 10);
  if (Number.isInteger(id)) {
    const [project] = await db.select({ workflow: videoProjects.workflow }).from(videoProjects).where(eq(videoProjects.id, id)).limit(1);
    if (project?.workflow === 'v1') redirect(`/v1/${id}`);
  }
  return <>{children}</>;
}
