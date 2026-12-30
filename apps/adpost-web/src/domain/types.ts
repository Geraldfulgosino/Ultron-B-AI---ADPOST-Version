/**
 * Domain model for ADPOST Edition. Field names are camelCase here; the
 * Supabase schema (supabase/migrations) uses the snake_case equivalents.
 * Every brand-owned record carries `brandId` (ADR-002).
 */

export type ID = string;
export type ISODate = string;

// ── Tenancy ──────────────────────────────────────────────────────────────

export type BrandRole = 'owner' | 'admin' | 'manager' | 'member' | 'viewer' | 'client';
export type AgencyRole = 'agency_owner' | 'agency_admin' | 'agency_manager';
/** Labels for assignment and filtering. They grant no permissions (mirrors migration 0008). */
export type JobFunction = 'client_manager' | 'seo_specialist' | 'web_developer' | 'employee' | 'other';
export type LifecycleStatus = 'active' | 'inactive' | 'archived';
/** Agencies can also be suspended by a Super Admin: then nobody but Super Admins can access them. */
export type AgencyStatus = LifecycleStatus | 'suspended';
/** Explicit collaboration permissions of a Client User (read-only without them). Mirrors migration 0009. */
export type ClientPermission = 'ai_chat' | 'comment_tasks' | 'download_reports';
export const CLIENT_PERMISSIONS: ClientPermission[] = ['ai_chat', 'comment_tasks', 'download_reports'];
/** Explicit conversation scopes, enforced by the data layer (not cosmetic labels). */
export type ConversationVisibility = 'agency_internal' | 'client_shared' | 'user_private';

export interface Agency {
    id: ID;
    name: string;
    slug: string;
    /** Subscription plan (Phase 16). ADPOST = 'internal' (unlimited). */
    planKey: import('./plans').PlanKey;
    description: string;
    logoUrl: string | null;
    status: AgencyStatus;
    timezone: string;
    defaultCurrency: string;
    contactEmail: string | null;
    createdAt: ISODate;
    updatedAt: ISODate;
    archivedAt: ISODate | null;
}

/** A client of an agency (product term "Client"; table `brands`). */
export interface Brand {
    id: ID;
    agencyId: ID;
    /** Denormalized for routing (/a/:agencySlug/c/:slug). Agency slugs never change. */
    agencySlug: string;
    name: string;
    /** Unique within the agency. */
    slug: string;
    status: LifecycleStatus;
    description: string;
    displayName: string | null;
    industry: string | null;
    logoUrl: string | null;
    primaryContactName: string | null;
    primaryContactEmail: string | null;
    timezone: string;
    currency: string;
    color: string;
    createdAt: ISODate;
    archivedAt: ISODate | null;
}

export interface User {
    id: ID;
    name: string;
    email: string;
    /** Suspended accounts lose all access immediately (profiles.deactivated_at). */
    deactivatedAt?: ISODate | null;
}

export interface AgencyMembership {
    id: ID;
    agencyId: ID;
    userId: ID;
    role: AgencyRole;
    jobFunction?: JobFunction | null;
}

export interface BrandMembership {
    id: ID;
    brandId: ID;
    userId: ID;
    role: BrandRole;
    /** Set only for role `client`: the client whose data the user may see. */
    clientId: ID | null;
    department: string | null;
    jobFunction?: JobFunction | null;
    /** Client Users only: explicit collaboration permissions (read-only by default). */
    permissions?: ClientPermission[];
    joinedAt: ISODate;
}

export type InvitationStatus = 'pending' | 'accepted' | 'cancelled' | 'expired';

export interface Invitation {
    id: ID;
    brandId: ID;
    email: string;
    role: BrandRole;
    clientId: ID | null;
    invitedBy: ID;
    status: InvitationStatus;
    /** Client Users only: permissions granted on acceptance. */
    permissions?: ClientPermission[];
    token: string;
    expiresAt: ISODate;
    createdAt: ISODate;
}

// ── Legacy parity: clients, websites, integrations, analytics, SEO ────────

export interface Client {
    id: ID;
    brandId: ID;
    name: string;
    slug: string;
    status: 'active' | 'archived';
    timezone: string;
    currency: string;
    businessGoals: string | null;
    createdAt: ISODate;
}

export type WebsitePlatform = 'wordpress' | 'shopify' | 'custom' | 'other' | 'unknown';
export type WebsiteEnvironment = 'production' | 'staging' | 'development';

export interface Website {
    id: ID;
    brandId: ID;
    /** Legacy inner client (client-portal scoping); optional. */
    clientId: ID | null;
    name: string;
    /** Host of websiteUrl; null for drafts without a known URL. */
    domain: string | null;
    /** Normalized http(s) URL; null = incomplete draft (never crawled or treated as connected). */
    websiteUrl: string | null;
    environment: WebsiteEnvironment;
    platform: WebsitePlatform;
    status: LifecycleStatus;
    isPrimary: boolean;
    description: string;
    primaryConversion: string | null;
    ga4PropertyId: string | null;
    gscSiteUrl: string | null;
    createdAt: ISODate;
    archivedAt: ISODate | null;
    /**
     * Development demonstration record (sample seed) on a reserved .example domain. Never crawled,
     * verified, monitored or connected; always labelled "Demo". Set at creation only.
     */
    isDemo: boolean;
}

export type IntegrationProvider = 'google_analytics' | 'google_search_console';
export type IntegrationStatus = 'pending' | 'connected' | 'error' | 'disconnected';

/** Credentials are never part of this type; they live server-side only. */
export interface Integration {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    provider: IntegrationProvider;
    status: IntegrationStatus;
    externalAccountName: string | null;
    externalPropertyName: string | null;
    lastSyncedAt: ISODate | null;
    lastErrorMessage: string | null;
    createdAt: ISODate;
    /** Demo dataset only: a simulated connection. No provider request is ever sent; always labelled "Simulated". */
    simulated?: boolean;
    /** Most recent sync attempts, newest first (simulated rows only locally). */
    syncHistory?: IntegrationSyncEvent[];
    /** Live mode only: the server's full state of the connection. Never contains credentials. */
    connection?: LiveConnection;
}

export interface LiveConnection {
    status: 'not_connected' | 'pending_authorization' | 'connected' | 'syncing' | 'sync_completed' | 'sync_failed'
        | 'credentials_expired' | 'permission_denied' | 'rate_limited' | 'disabled';
    /** Email of the connected Google account; null for Client Users and until sign-in is finished. */
    accountName: string | null;
    propertyId: string | null;
    propertyName: string | null;
    enabled: boolean;
    lastSuccessAt: ISODate | null;
    lastFailureAt: ISODate | null;
    lastError: string | null;
    errorCategory: string | null;
    /** When the scheduler may sync next; null while an administrator has to act first. */
    nextSyncAt: ISODate | null;
}

export interface IntegrationSyncEvent {
    at: ISODate;
    ok: boolean;
    message: string;
}

export type DeviceKey = 'desktop' | 'mobile' | 'tablet';

/** Per-day splits. Each map sums exactly to its parent total (sessions or GSC clicks). */
export interface MetricBreakdown {
    /** GA4 sessions by device category. */
    device: Record<DeviceKey, number>;
    /** GA4 sessions by default channel group. */
    source: Record<string, number>;
    /** GA4 sessions by country. */
    country: Record<string, number>;
    /** GSC clicks by device. */
    searchDevice: Record<DeviceKey, number>;
    /** GSC clicks by country. */
    searchCountry: Record<string, number>;
}

export interface DailyMetric {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    date: string; // YYYY-MM-DD
    sessions: number;
    users: number;
    conversions: number;
    clicks: number;
    impressions: number;
    /** Average position, lower is better. */
    position: number;
    /** GA4 engaged sessions (engagement rate = engagedSessions / sessions). Absent on older rows. */
    engagedSessions?: number;
    breakdown?: MetricBreakdown;
}

export interface SearchQuery {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    /** Start of the weekly bucket (YYYY-MM-DD). Legacy stores daily rows; weekly keeps local storage small. */
    date: string;
    query: string;
    clicks: number;
    impressions: number;
    position: number;
}

export interface LandingPage {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    /** Start of the weekly bucket (YYYY-MM-DD). */
    date: string;
    path: string;
    sessions: number;
    conversions: number;
    bounceRate: number;
}

export type AuditCategory = 'indexability' | 'on_page' | 'links' | 'performance' | 'structured_data';

export interface AuditIssue {
    code: string;
    label: string;
    category: AuditCategory;
    severity: Severity;
    /** Affected pages. */
    count: number;
    examples: string[];
}

/**
 * A weekly site-audit snapshot. Locally only the VCA demo dataset writes these (simulated: true,
 * no crawl ran). The health score is computed on read by domain/audit.ts, never stored.
 */
export interface SiteAudit {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    date: string;
    simulated: boolean;
    pagesCrawled: number;
    issues: AuditIssue[];
    /** Simulated lab measurements (milliseconds / unitless CLS). */
    lab: { mobileLcpMs: number; desktopLcpMs: number; cls: number; inpMs: number };
    /** Simulated visibility index (0-100) for this site and fictitious competitors on .example domains. */
    competitors: Array<{ name: string; domain: string; visibility: number; sharedKeywords: number; isSelf: boolean }>;
}

export type SeoInsightStatus = 'pending' | 'reviewed' | 'approved' | 'dismissed';
export type SeoInsightType = 'traffic_drop' | 'ctr_opportunity' | 'ranking_opportunity' | 'conversion_gap' | 'technical_issue' | 'content_gap';
export type Severity = 'low' | 'medium' | 'high';

export interface SeoInsight {
    id: ID;
    brandId: ID;
    clientId: ID | null;
    websiteId: ID;
    type: SeoInsightType;
    severity: Severity;
    status: SeoInsightStatus;
    /** Dedupe key from the rule that raised it (e.g. ctr:<site>:<query>). */
    subject: string;
    title: string;
    summary: string;
    recommendation: string;
    evidence: Record<string, string | number>;
    source: 'rules' | 'agent';
    reviewedBy: ID | null;
    reviewedAt: ISODate | null;
    reviewNotes: string | null;
    createdAt: ISODate;
    /** Finer label shown with the type (e.g. "Internal linking", "Mobile performance"). */
    category?: string;
    priority?: TaskPriority;
    assignedAgentId?: ID | null;
    taskId?: ID | null;
    /** Demo dataset only: evidence comes from synthetic data. */
    simulated?: boolean;
}

export type N8nEvent = 'report.generated' | 'insight.approved' | 'approval.decided' | 'task.completed';
export const N8N_EVENTS: N8nEvent[] = ['report.generated', 'insight.approved', 'approval.decided', 'task.completed'];

export interface N8nConnection {
    id: ID;
    brandId: ID;
    name: string;
    /** Only the host is stored client-side; the full signed URL stays server-side. */
    webhookHost: string;
    events: N8nEvent[];
    active: boolean;
    createdAt: ISODate;
}

export interface N8nDelivery {
    id: ID;
    brandId: ID;
    connectionId: ID;
    event: N8nEvent | 'connection.test';
    status: 'simulated' | 'delivered' | 'failed';
    attempt: number;
    responseCode: number | null;
    error: string | null;
    createdAt: ISODate;
}

export interface AuditLog {
    id: ID;
    brandId: ID;
    actorId: ID;
    action: string;
    subjectType: string;
    subjectId: ID;
    createdAt: ISODate;
}

// ── AI workforce ──────────────────────────────────────────────────────────

export type AgentTemplateKey = 'seo_manager' | 'technical_seo' | 'content_seo' | 'statistics_seo' | 'web_design' | 'web_development';
export type AgentTeam = 'seo' | 'web';

export type ToolKey =
    | 'read_analytics'
    | 'read_search_console'
    | 'read_knowledge'
    | 'audit_site'
    | 'draft_content'
    | 'propose_design'
    | 'propose_code'
    | 'create_task'
    | 'delegate'
    | 'request_approval';

export interface ModelRef {
    provider: 'simulated' | 'anthropic' | 'openai';
    model: string;
}

export interface AgentLimits {
    maxOutputTokens: number;
    maxRunsPerDay: number;
    monthlyBudgetUsd: number;
}

export interface AgentInstance {
    id: ID;
    brandId: ID;
    templateKey: AgentTemplateKey;
    displayName: string;
    handle: string;
    active: boolean;
    model: ModelRef;
    activeInstructionVersionId: ID;
    tools: ToolKey[];
    limits: AgentLimits;
    /** Usable by the client's users who hold the ai_chat permission. Instructions stay staff-only. */
    clientFacing?: boolean;
    createdAt: ISODate;
    updatedAt: ISODate;
}

export interface InstructionVersion {
    id: ID;
    brandId: ID;
    agentInstanceId: ID;
    version: number;
    instructions: string;
    note: string;
    createdBy: ID;
    createdAt: ISODate;
}

export type Actor = { type: 'user'; userId: ID } | { type: 'agent'; agentInstanceId: ID } | { type: 'system' };

export interface Attachment {
    id: ID;
    name: string;
    sizeBytes: number;
    mimeType: string;
    /** Text content passed to the agent (text files only, truncated). Binary files are metadata-only locally. */
    textExcerpt: string | null;
    knowledgeDocumentId: ID | null;
}

export type ProposalStatus = 'proposed' | 'applied' | 'dismissed';

/** An action an agent proposed in a message. Humans apply or dismiss it; nothing runs automatically. */
export interface Proposal {
    id: ID;
    action:
        | { type: 'create_task'; title: string; description: string; priority: TaskPriority }
        | { type: 'request_approval'; kind: ApprovalKind; title: string; summary: string }
        | { type: 'delegate'; handle: string; brief: string };
    status: ProposalStatus;
    /** Task, approval or message id produced when applied. */
    resultId: ID | null;
}

export type ConversationKind = 'direct' | 'group';
export type TeamKey = 'seo' | 'web' | 'all';

export interface Conversation {
    id: ID;
    brandId: ID;
    kind: ConversationKind;
    title: string;
    agentInstanceIds: ID[];
    teamKey: TeamKey | null;
    /** Optional website scope: agents then use only this website and its tools. */
    websiteId?: ID | null;
    /** Default agency_internal. client_shared: visible to the client's users with ai_chat; user_private: creator only. */
    visibility?: ConversationVisibility;
    createdBy: ID;
    archived: boolean;
    summary: string | null;
    createdAt: ISODate;
    updatedAt: ISODate;
}

export type ExecutionMode = 'simulated' | 'live';

export interface Message {
    id: ID;
    brandId: ID;
    conversationId: ID;
    author: Actor;
    body: string;
    mentions: ID[];
    attachments: Attachment[];
    status: 'sent' | 'failed';
    executionId: ID | null;
    mode: ExecutionMode | null;
    proposals: Proposal[];
    /** For agent replies and failures: the user message being answered (used by retry). */
    replyToId: ID | null;
    createdAt: ISODate;
}

export type ExecutionStatus = 'running' | 'succeeded' | 'failed' | 'limited';

export interface AgentExecution {
    id: ID;
    brandId: ID;
    agentInstanceId: ID;
    conversationId: ID | null;
    triggerMessageId: ID | null;
    parentExecutionId: ID | null;
    handoffDepth: number;
    status: ExecutionStatus;
    mode: ExecutionMode;
    provider: ModelRef['provider'];
    model: string;
    instructionVersion: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    error: string | null;
    /** AI connection that served (or was attempted for) the run; absent on older records. */
    connectionId?: ID | null;
    startedAt: ISODate;
    finishedAt: ISODate | null;
}

// ── Work ──────────────────────────────────────────────────────────────────

export interface Project {
    id: ID;
    brandId: ID;
    name: string;
    description: string;
    status: 'active' | 'on_hold' | 'completed';
    websiteId: ID | null;
    /** Shared with the client's users (read-only; comments need the comment_tasks permission). */
    clientVisible?: boolean;
    createdAt: ISODate;
}

export type TaskStatus = 'todo' | 'in_progress' | 'review' | 'done' | 'blocked';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type Assignee = { type: 'user'; userId: ID } | { type: 'agent'; agentInstanceId: ID } | null;

export interface Task {
    id: ID;
    brandId: ID;
    projectId: ID;
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    assignee: Assignee;
    createdBy: Actor;
    sourceMessageId: ID | null;
    dueDate: string | null;
    /** SEO insight this task addresses. */
    insightId?: ID | null;
    createdAt: ISODate;
    updatedAt: ISODate;
}

export interface TaskComment {
    id: ID;
    brandId: ID;
    taskId: ID;
    authorId: ID;
    body: string;
    createdAt: ISODate;
}

export type ApprovalKind = 'publish_content' | 'deploy_change' | 'run_webhook' | 'external_action' | 'budget_increase';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ApprovalRequest {
    id: ID;
    brandId: ID;
    kind: ApprovalKind;
    title: string;
    summary: string;
    payload: Record<string, string>;
    requestedBy: Actor;
    status: ApprovalStatus;
    decidedBy: ID | null;
    decidedAt: ISODate | null;
    decisionNote: string | null;
    taskId: ID | null;
    executionId: ID | null;
    createdAt: ISODate;
    /** Demo dataset only: deciding it never runs an external operation. */
    simulated?: boolean;
}

// ── Web Studio ───────────────────────────────────────────────────────────

export type WebChangeStage = 'brief' | 'design' | 'development' | 'review' | 'awaiting_approval' | 'released' | 'cancelled';

export interface ChecklistItem {
    key: string;
    label: string;
    done: boolean;
}

/** A website change moving brief → design → development → review → approval → release. */
export interface WebChange {
    id: ID;
    brandId: ID;
    websiteId: ID;
    title: string;
    brief: string;
    stage: WebChangeStage;
    designProposal: string | null;
    designExecutionId: ID | null;
    devProposal: string | null;
    devExecutionId: ID | null;
    checklist: ChecklistItem[];
    approvalId: ID | null;
    createdBy: ID;
    releasedAt: ISODate | null;
    createdAt: ISODate;
    updatedAt: ISODate;
}

// ── Knowledge ─────────────────────────────────────────────────────────────

export type KnowledgeKind = 'brand_guide' | 'product' | 'seo_policy' | 'faq' | 'note' | 'upload';

export interface KnowledgeDocument {
    id: ID;
    brandId: ID;
    title: string;
    kind: KnowledgeKind;
    content: string;
    tags: string[];
    sizeBytes: number;
    createdBy: ID;
    createdAt: ISODate;
    updatedAt: ISODate;
}

export interface KnowledgeChunk {
    id: ID;
    brandId: ID;
    documentId: ID;
    index: number;
    text: string;
}
