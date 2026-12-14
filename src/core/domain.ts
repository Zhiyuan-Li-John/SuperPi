export type TicketStatus =
  | 'queued'
  | 'working'
  | 'waiting_human'
  | 'completed'
  | 'failed'
  | 'stopped';

export type Project = {
  id: string;
  name: string;
  description: string;
  folder: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
};

export type Ticket = {
  id: string;
  title: string;
  prompt: string;
  status: TicketStatus;
  projectId: string | null;
  parentIds: string[];
  originMessageId: string | null;
  machine: string;
  folder: string;
  summary: string;
  humanQuestion: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MessageKind = 'chat' | 'ack' | 'result' | 'problem' | 'attention' | 'progress';

export type FileAttachment = {
  id: string;
  name: string;
  size: number;
};

export type ChatMessage = {
  id: string;
  scope: string; // 'main' or ticketId
  role: 'user' | 'assistant' | 'system';
  kind: MessageKind;
  ticketId: string | null;
  replyTo: string | null;
  text: string;
  files?: FileAttachment[];
  createdAt: string;
};

export type DailyUsage = {
  day: string; // YYYY-MM-DD (UTC)
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
};

export type AgentActivity = {
  session: string;
  working: boolean;
  waiting?: boolean;
  agent?: string;
  tool?: string;
  detail?: string;
};

export type RuntimeEvent =
  | { type: 'message'; message: ChatMessage }
  | { type: 'message_deleted'; id: string; scope: string }
  | { type: 'ticket'; ticket: Ticket }
  | { type: 'ticket_deleted'; id: string; deletedMessageIds: string[] }
  | { type: 'project'; project: Project }
  | { type: 'project_deleted'; id: string }
  | { type: 'activity'; activity: AgentActivity }
  | { type: 'memory_updated' }
  | { type: 'machines_updated' }
  | { type: 'permits_updated' }
  | { type: 'usage'; usage: DailyUsage };
