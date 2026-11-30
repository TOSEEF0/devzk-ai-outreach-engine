import ExcelJS from 'exceljs';
import type { ChannelRecord, ResearchExportRow } from '../../shared/types.ts';

/**
 * Prevents CSV spreadsheet formula injection by prefixing cells beginning with =, +, -, @, tab, or CR.
 */
function sanitizeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    str = `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const EXPORT_COLUMNS: Array<{
  header: string;
  key: string;
  width: number;
  getValue: (c: ChannelRecord) => string | number;
}> = [
  { header: 'Channel Name', key: 'channel_name', width: 30, getValue: (c) => c.channel_name },
  { header: 'YouTube Channel ID', key: 'youtube_channel_id', width: 26, getValue: (c) => c.youtube_channel_id },
  { header: 'Channel URL', key: 'channel_url', width: 46, getValue: (c) => c.channel_url },
  {
    header: 'Subscribers',
    key: 'subscriber_count',
    width: 14,
    getValue: (c) => (c.hidden_subscriber_count || c.subscriber_count === null ? 'Hidden' : c.subscriber_count),
  },
  { header: 'Video Count', key: 'video_count', width: 14, getValue: (c) => c.video_count },
  { header: 'Total Views', key: 'view_count', width: 16, getValue: (c) => c.view_count },
  {
    header: 'Reported Country',
    key: 'reported_country',
    width: 18,
    getValue: (c) => c.reported_country ?? 'Unknown',
  },
  {
    header: 'Location Evidence Type',
    key: 'location_evidence_type',
    width: 24,
    getValue: (c) => c.location_evidence_type,
  },
  {
    header: 'Location Evidence Summary',
    key: 'location_summary',
    width: 44,
    getValue: (c) => c.location_evidence?.summary ?? '',
  },
  { header: 'Niche', key: 'niche', width: 20, getValue: (c) => c.niche },
  { header: 'Relevance Score', key: 'relevance_score', width: 16, getValue: (c) => c.relevance_score },
  { header: 'Last Upload Date', key: 'last_upload_date', width: 22, getValue: (c) => c.last_upload_date ?? '' },
  { header: 'Recent Long-Form Videos', key: 'recent_long_form_videos', width: 22, getValue: (c) => c.recent_long_form_videos },
  { header: 'Discovery Source', key: 'discovery_source', width: 20, getValue: (c) => c.discovery_source },
  { header: 'Research Status', key: 'research_status', width: 18, getValue: (c) => c.research_status },
  { header: 'Public Website', key: 'public_website_url', width: 32, getValue: (c) => c.public_website_url ?? '' },
  { header: 'Discovered At', key: 'discovered_at', width: 24, getValue: (c) => c.discovered_at },
];

export function generateLeadsCsv(channels: ChannelRecord[]): string {
  const headerLine = EXPORT_COLUMNS.map((col) => sanitizeCsvCell(col.header)).join(',');
  const rows = channels.map((channel) =>
    EXPORT_COLUMNS.map((col) => sanitizeCsvCell(col.getValue(channel))).join(',')
  );
  return [headerLine, ...rows].join('\r\n');
}

export async function generateLeadsExcelBuffer(channels: ChannelRecord[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'DEVZK AI Outreach Engine';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('YouTube Leads', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = EXPORT_COLUMNS.map((col) => ({
    header: col.header,
    key: col.key,
    width: col.width,
  }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FF111827' }, size: 11 };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFF3F4F6' },
  };
  headerRow.border = {
    bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
  };

  for (const channel of channels) {
    const rowData: Record<string, string | number> = {};
    for (const col of EXPORT_COLUMNS) {
      const val = col.getValue(channel);
      rowData[col.key] =
        typeof val === 'string' && /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;
    }
    sheet.addRow(rowData);
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

const PHASE2_EXPORT_COLUMNS: Array<{
  header: string;
  key: string;
  width: number;
  getValue: (r: ResearchExportRow) => string | number;
}> = [
  { header: 'Channel Name', key: 'channel_name', width: 28, getValue: (r) => r.channel_name },
  { header: 'Channel URL', key: 'channel_url', width: 44, getValue: (r) => r.channel_url },
  {
    header: 'Subscribers',
    key: 'subscribers',
    width: 14,
    getValue: (r) => (r.hidden_subscriber_count || r.subscriber_count === null ? 'Hidden' : r.subscriber_count),
  },
  { header: 'Niche', key: 'niche', width: 20, getValue: (r) => r.niche },
  {
    header: 'Country / Location Evidence',
    key: 'location_evidence',
    width: 34,
    getValue: (r) =>
      r.reported_country
        ? `${r.reported_country} — ${r.location_evidence_summary}`
        : r.location_evidence_summary || 'Unknown',
  },
  {
    header: 'Official Website',
    key: 'official_website_url',
    width: 34,
    getValue: (r) => r.official_website_url ?? '',
  },
  {
    header: 'Public Business Email',
    key: 'public_business_email',
    width: 30,
    getValue: (r) => r.public_business_email ?? '',
  },
  {
    header: 'Email Source URL',
    key: 'email_source_url',
    width: 44,
    getValue: (r) => r.email_source_url ?? '',
  },
  {
    header: 'Validation Status',
    key: 'validation_status',
    width: 18,
    getValue: (r) => r.validation_status,
  },
  {
    header: 'Research Status',
    key: 'research_status',
    width: 16,
    getValue: (r) => r.research_status,
  },
  {
    header: 'Personalized Email Subject',
    key: 'draft_subject',
    width: 38,
    getValue: (r) => r.draft_subject ?? '',
  },
  {
    header: 'Personalized Email Body',
    key: 'draft_body',
    width: 68,
    getValue: (r) => r.draft_body ?? '',
  },
  {
    header: 'Qualification Score',
    key: 'qualification_score',
    width: 18,
    getValue: (r) => (r.qualification_score !== undefined && r.qualification_score !== null ? r.qualification_score : ''),
  },
  {
    header: 'Lead Category',
    key: 'lead_category',
    width: 18,
    getValue: (r) => r.lead_category ?? '',
  },
  {
    header: 'CRM Stage',
    key: 'crm_stage',
    width: 18,
    getValue: (r) => r.crm_stage ?? 'New Lead',
  },
  {
    header: 'Outreach Status',
    key: 'outreach_status',
    width: 18,
    getValue: (r) => r.outreach_status ?? 'not_queued',
  },
  {
    header: 'Reply Classification',
    key: 'reply_classification',
    width: 22,
    getValue: (r) => r.reply_classification ?? '',
  },
];

export function generateResearchLeadsCsv(rows: ResearchExportRow[]): string {
  const headerLine = PHASE2_EXPORT_COLUMNS.map((col) => sanitizeCsvCell(col.header)).join(',');
  const dataLines = rows.map((row) =>
    PHASE2_EXPORT_COLUMNS.map((col) => sanitizeCsvCell(col.getValue(row))).join(',')
  );
  return [headerLine, ...dataLines].join('\r\n');
}

export async function generateResearchLeadsExcelBuffer(rows: ResearchExportRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'DEVZK AI Outreach Engine';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Email Research Prospects', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = PHASE2_EXPORT_COLUMNS.map((col) => ({
    header: col.header,
    key: col.key,
    width: col.width,
  }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FF111827' }, size: 11 };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFF3F4F6' },
  };
  headerRow.border = {
    bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
  };

  for (const row of rows) {
    const rowData: Record<string, string | number> = {};
    for (const col of PHASE2_EXPORT_COLUMNS) {
      const val = col.getValue(row);
      rowData[col.key] =
        typeof val === 'string' && /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;
    }
    const added = sheet.addRow(rowData);
    added.alignment = { vertical: 'top', wrapText: true };
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

