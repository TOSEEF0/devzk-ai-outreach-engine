import { Menu } from 'lucide-react';
import type { NavSection } from '../api/client.ts';

interface TopBarProps {
  activeSection: NavSection;
  onNavigate: (section: NavSection, subTab?: 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  onToggleMobileMenu: () => void;
}

const SECTION_TITLES: Record<NavSection, string> = {
  dashboard: 'Dashboard',
  'lead-discovery': 'Lead Discovery',
  'email-research': 'Email Research',
  'qualified-leads': 'Qualified Leads',
  'email-drafts': 'Email Drafts',
  campaigns: 'Campaigns',
  'sending-queue': 'Sending Queue',
  'inbox-replies': 'Inbox & Replies',
  'crm-pipeline': 'CRM Pipeline',
  analytics: 'Analytics',
  'suppression-list': 'Suppression List',
  settings: 'Settings',
};

export function TopBar({ activeSection, onNavigate, onToggleMobileMenu }: TopBarProps) {
  return (
    <header className="h-14 border-b border-neutral-200 bg-white px-6 flex items-center justify-between gap-4 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onToggleMobileMenu}
          aria-label="Toggle navigation menu"
          className="lg:hidden p-1.5 rounded-md border border-neutral-200 text-neutral-700 hover:bg-neutral-50"
        >
          <Menu className="w-4 h-4" />
        </button>
        <div className="flex items-center gap-2 text-sm text-neutral-500 truncate">
          <span className="hidden sm:inline">Devzk</span>
          <span className="hidden sm:inline" aria-hidden="true">
            /
          </span>
          <h1 className="text-neutral-900 font-semibold truncate">
            {SECTION_TITLES[activeSection]}
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        {activeSection !== 'lead-discovery' && (
          <button
            type="button"
            onClick={() => onNavigate('lead-discovery', 'find-leads')}
            className="px-3.5 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 transition-colors whitespace-nowrap shrink-0"
          >
            New Discovery Campaign
          </button>
        )}
      </div>
    </header>
  );
}
