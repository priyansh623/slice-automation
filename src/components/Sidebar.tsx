'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Activity, BookOpen, FolderOpen } from 'lucide-react';

const TABS = [['/video-projects', 'Projects', FolderOpen], ['/skills', 'Skills', BookOpen], ['/status', 'Status', Activity]] as const;

export default function Sidebar() {
  const path = usePathname();
  return (
    <nav style={{ width: 76, flexShrink: 0, background: '#FFFFFF', borderRight: '1px solid #ECECE8', display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'fixed', top: 0, left: 0, bottom: 0, zIndex: 40, padding: '20px 0 14px', gap: 4 }}>
      <div style={{ font: '700 20px/1 Satoshi', letterSpacing: '-0.04em', color: '#6C47FF', marginBottom: 22 }}>soma</div>
      {TABS.map(([href, label, Icon]) => {
        const active = path.startsWith(href);
        return (
          <Link key={href} href={href} aria-current={active ? 'page' : undefined} style={{ textDecoration: 'none' }}>
            <span style={{ width: 60, padding: '9px 0 8px', borderRadius: 10, background: active ? '#F0F0EC' : 'transparent', color: active ? '#111113' : '#75757C', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, font: '500 11px/1 Satoshi' }}>
              <Icon size={19} />
              {label}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
