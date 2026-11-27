import { redirect } from 'next/navigation';

/** The breakdown is no longer its own screen: it is a view on Scene 1. */
export default async function Breakdown({ params }: { params: Promise<{ id: string }> }) {
  redirect(`/v1/${(await params).id}/scene1`);
}
