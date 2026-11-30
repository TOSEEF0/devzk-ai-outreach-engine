import {
  Ban,
  BarChart3,
  Clock,
  FileText,
  FolderKanban,
  Inbox,
  Kanban,
  LayoutDashboard,
  LogOut,
  MailSearch,
  Search,
  Settings,
  Star,
} from 'lucide-react';
import type { NavSection } from '../api/client.ts';

interface SidebarProps {
  activeSection: NavSection;
  onSelect: (section: NavSection) => void;
  activeDiscoveryJobCount: number;
  pendingQueueCount: number;
  unreadRepliesCount: number;
  userEmail: string | null;
  userName: string | null;
  onSignOut: () => void;
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'lead-discovery', label: 'Lead Discovery', icon: Search },
  { id: 'email-research', label: 'Email Research', icon: MailSearch },
  { id: 'qualified-leads', label: 'Qualified Leads', icon: Star },
  { id: 'email-drafts', label: 'Email Drafts', icon: FileText },
  { id: 'campaigns', label: 'Campaigns', icon: FolderKanban },
  { id: 'sending-queue', label: 'Sending Queue', icon: Clock },
  { id: 'inbox-replies', label: 'Inbox & Replies', icon: Inbox },
  { id: 'crm-pipeline', label: 'CRM Pipeline', icon: Kanban },
  { id: 'analytics', label: 'Analytics', icon: BarChart3 },
  { id: 'suppression-list', label: 'Suppression List', icon: Ban },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function Sidebar({
  activeSection,
  onSelect,
  activeDiscoveryJobCount,
  pendingQueueCount,
  unreadRepliesCount,
  userEmail,
  userName,
  onSignOut,
}: SidebarProps) {
  return (
    <aside className="w-60 shrink-0 border-r border-neutral-200 bg-white flex flex-col min-h-screen">
      <div className="h-14 px-5 flex items-center border-b border-neutral-200">
        <button
          type="button"
          onClick={() => onSelect('dashboard')}
          className="text-left text-sm font-semibold tracking-tight text-neutral-900 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-neutral-900"
        >
          DEVZK Outreach Engine
        </button>
      </div>

      <nav className="flex-1 px-3 py-3 space-y-0.5 overflow-y-auto" aria-label="Main navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          let count = 0;
          if (item.id === 'lead-discovery') count = activeDiscoveryJobCount;
          if (item.id === 'sending-queue') count = pendingQueueCount;
          if (item.id === 'inbox-replies') count = unreadRepliesCount;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelect(item.id)}
              className={`w-full flex items-center justify-between px-3 py-2 text-xs rounded-md transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-neutral-900 ${
                isActive
                  ? 'bg-neutral-100 text-neutral-900 font-semibold'
                  : 'text-neutral-600 hover:bg-neutral-50 hover:text-neutral-900 font-medium'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">{item.label}</span>
              </span>
              {count > 0 && (
                <span className="font-mono tabular-nums text-[11px] text-neutral-800 ml-2">
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="px-4 py-3.5 border-t border-neutral-200 space-y-2.5 bg-white">
        <div className="min-w-0">
          <div className="text-xs font-medium text-neutral-900 truncate">
            {userName || 'Signed in'}
          </div>
          {userEmail && <div className="text-[11px] text-neutral-500 truncate">{userEmail}</div>}
        </div>
        <button
          type="button"
          onClick={onSignOut}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-md text-neutral-700 hover:bg-neutral-50 hover:text-neutral-900 transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          Sign Out
        </button>
      </div>
    </aside>
  );
}
