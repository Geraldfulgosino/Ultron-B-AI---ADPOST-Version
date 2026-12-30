/**
 * Backend contracts. UI code depends only on these interfaces (ADR-003).
 * The local adapter (src/data/local) implements them today; a Supabase adapter
 * implements the same interfaces in Phase 17.
 *
 * Every method is scoped to the signed-in user. Implementations MUST enforce
 * authorization themselves; callers are never trusted.
 */
import type * as T from '@/domain/types';
import type { Capability } from './access';
import type { ReportData, ReportFilters, SeriesPoint } from '@/domain/analytics';
import type { AgentTemplate } from '@/domain/agents';
import type { Anomaly, Opportunity, WebsiteComparisonRow } from '@/domain/intelligence';
import type { RetrievalHit } from '@/domain/knowledge';
import type { AgencyUsage } from '@/domain/plans';
import type * as AI from '@/domain/aiProviders';

export interface Session {
    user: T.User;
}

export interface AuthApi {
    signIn(email: string, password: string): Promise<Session>;
    /** Creates an account with no memberships; access comes from invitations. */
    register(input: { name: string; email: string; password: string }): Promise<Session>;
    signOut(): Promise<void>;
    currentSession(): Session | null;
    /** Personal profile only. Roles and memberships are never editable here. */
    updateProfile(input: { name: string }): Promise<Session>;
    changePassword(currentPassword: string, newPassword: string): Promise<void>;
    /**
     * Sends a reset link when an account exists. Resolves the same way either way (no account
     * enumeration). Local mode sends nothing.
     */
    requestPasswordReset(email: string): Promise<void>;
    /** Sets a new password inside a recovery session opened from a reset link. */
    completePasswordReset(newPassword: string): Promise<Session>;
    /** True while a recovery session from a reset link is open (the reset page shows its form). */
    inRecovery(): boolean;
    /** Session changes the app did not start itself: expiry, other tabs, suspension, recovery. */
    onSessionChange(listener: (session: Session | null) => void): () => void;
}

export interface BrandAccess {
    brand: T.Brand;
    role: import('./access').EffectiveRole;
    roleLabel: string;
    can: Record<Capability, boolean>;
    /** For client users: the only client they may see. */
    clientId: T.ID | null;
    /** Roles this user may grant in the brand (empty = cannot manage members). */
    assignableRoles: T.BrandRole[];
    /** Client Users only: explicit permissions (empty for everyone else). */
    clientPermissions: T.ClientPermission[];
    isSuperAdmin: boolean;
}

export interface BrandInput {
    name: string;
    description?: string;
    timezone?: string;
    currency?: string;
    color?: string;
}

export interface WorkspaceApi {
    me(): T.User;
    listBrands(): Promise<BrandAccess[]>;
    /**
     * Throws AccessDeniedError for unknown or inaccessible slugs. Client slugs are unique per agency,
     * so pass the agency slug; without it the slug must be unambiguous among accessible clients.
     */
    brandBySlug(slug: string, agencySlug?: string): Promise<BrandAccess>;
    /** Agency staff only: plan + metered usage for the agency. */
    agencyUsage(): Promise<AgencyUsage>;
    /** True for agency staff (may create brands). */
    canCreateBrands(): Promise<boolean>;
    /** Agency staff only. */
    createBrand(input: BrandInput): Promise<T.Brand>;
    updateBrand(brandId: T.ID, input: Partial<BrandInput> & { status?: T.Brand['status'] }): Promise<T.Brand>;
}

// ── Agencies and their clients (migration 0008) ───────────────────────────

export interface AgencyAccess {
    /** Member of this agency (any role). */
    isMember: boolean;
    /** Agency owner/admin or platform admin: edit the agency profile. */
    canEdit: boolean;
    /** Platform admins only: archive / restore / deactivate. */
    canChangeStatus: boolean;
    /** Agency owners/admins: add clients. */
    canAddClients: boolean;
    /**
     * May open the agency workspace (overview, clients, settings): platform admins, agency members
     * and client staff. False for Client Users, who only use their client's portal.
     */
    workspace: boolean;
}

export interface AgencyView extends T.Agency {
    access: AgencyAccess;
    /** Counts over clients the caller can read; null when the caller sees the directory only. */
    counts: { clients: number; activeClients: number; archivedClients: number; websites: number; demoWebsites: number } | null;
}

export interface AgencyInput {
    name: string;
    /** Defaults to a slug of the name. Immutable once created. */
    slug?: string;
    description?: string;
    logoUrl?: string | null;
    timezone?: string;
    defaultCurrency?: string;
    contactEmail?: string | null;
}

export interface AgencyClientInput {
    name: string;
    /** Unique within the agency. Defaults to a slug of the name. Immutable once created. */
    slug?: string;
    displayName?: string | null;
    description?: string;
    industry?: string | null;
    logoUrl?: string | null;
    primaryContactName?: string | null;
    primaryContactEmail?: string | null;
    status?: T.LifecycleStatus;
}

export interface ClientCard {
    client: T.Brand;
    roleLabel: string;
    canAdmin: boolean;
    /** Real counts from stored records only; nothing is estimated. */
    counts: { websites: number; projects: number | null; openTasks: number | null; connectedIntegrations: number | null };
    primaryWebsite: { id: T.ID; name: string; domain: string | null } | null;
}

export interface AgencyOverview {
    agency: AgencyView;
    clients: number;
    websites: number;
    /** Demonstration records (sample seed), included in `websites`. */
    demoWebsites: number;
    websitesWithoutUrl: number;
    activeProjects: number;
    openTasks: number;
    aiRunsThisMonth: number;
    integrations: { connected: number; pending: number; error: number };
}

export interface PlatformOverview {
    agencies: number;
    suspendedAgencies: number;
    clients: number;
    websites: number;
    demoWebsites: number;
    suspendedUsers: number;
    pendingInvitations: number;
    enabledAgents: number;
    activeUsers: number;
    integrations: { connected: number; error: number };
    aiRequestsThisMonth: number;
}

export interface AgenciesApi {
    isPlatformAdmin(): Promise<boolean>;
    list(filter?: { status?: T.AgencyStatus | 'all'; query?: string }): Promise<AgencyView[]>;
    bySlug(slug: string): Promise<AgencyView>;
    /** Platform admins only; the creator becomes the agency owner. */
    create(input: AgencyInput): Promise<AgencyView>;
    /** Profile: agency owners/admins and platform admins. Status: platform admins only. */
    update(agencyId: T.ID, patch: Partial<Omit<AgencyInput, 'slug'>> & { status?: T.AgencyStatus }): Promise<AgencyView>;
    clients(agencyId: T.ID, filter?: { status?: T.LifecycleStatus | 'all'; query?: string }): Promise<ClientCard[]>;
    /** Agency owners/admins; the client gets its own six agents. */
    createClient(agencyId: T.ID, input: AgencyClientInput): Promise<T.Brand>;
    /** Client admins (and agency owners/admins). Archive/restore via status. */
    updateClient(brandId: T.ID, patch: Partial<Omit<AgencyClientInput, 'slug'>>): Promise<T.Brand>;
    overview(agencyId: T.ID): Promise<AgencyOverview>;
    /** Platform admins only: directory totals. */
    platformOverview(): Promise<PlatformOverview>;
}

export interface ClientInput {
    name: string;
    status?: T.Client['status'];
    timezone?: string;
    currency?: string;
    businessGoals?: string | null;
}

export interface ClientsApi {
    list(brandId: T.ID): Promise<T.Client[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.Client>;
    create(brandId: T.ID, input: ClientInput): Promise<T.Client>;
    update(brandId: T.ID, id: T.ID, input: Partial<ClientInput>): Promise<T.Client>;
    remove(brandId: T.ID, id: T.ID): Promise<void>;
}

export interface WebsiteInput {
    name: string;
    /** Full http(s) URL; omit or null for a draft whose address is not known yet. */
    websiteUrl?: string | null;
    environment?: T.WebsiteEnvironment;
    platform?: T.WebsitePlatform;
    status?: T.Website['status'];
    isPrimary?: boolean;
    description?: string;
    /** Legacy inner client; optional. */
    clientId?: T.ID | null;
    primaryConversion?: string | null;
    ga4PropertyId?: string | null;
    gscSiteUrl?: string | null;
}

export interface WebsitesApi {
    list(brandId: T.ID, filter?: { clientId?: T.ID; includeArchived?: boolean }): Promise<T.Website[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.Website>;
    create(brandId: T.ID, input: WebsiteInput): Promise<T.Website>;
    update(brandId: T.ID, id: T.ID, input: Partial<WebsiteInput>): Promise<T.Website>;
    remove(brandId: T.ID, id: T.ID): Promise<void>;
}

export interface MemberView extends T.BrandMembership {
    name: string;
    email: string;
    clientName: string | null;
}

export interface MembersApi {
    list(brandId: T.ID): Promise<MemberView[]>;
    updateRole(brandId: T.ID, membershipId: T.ID, role: T.BrandRole, clientId?: T.ID | null): Promise<MemberView>;
    remove(brandId: T.ID, membershipId: T.ID): Promise<void>;
}

/** The invite token is never returned to listing callers. */
export type InvitationView = Omit<T.Invitation, 'token'>;

export interface InvitationPreview {
    brandName: string;
    brandSlug: string;
    role: T.BrandRole;
    email: string;
    status: T.InvitationStatus;
    expiresAt: T.ISODate;
}

export interface InvitationsApi {
    list(brandId: T.ID): Promise<InvitationView[]>;
    send(
        brandId: T.ID,
        input: { email: string; role: T.BrandRole; clientId?: T.ID | null; permissions?: T.ClientPermission[] },
    ): Promise<{ invitation: InvitationView; devAcceptPath?: string }>;
    cancel(brandId: T.ID, id: T.ID): Promise<void>;
    preview(token: string): Promise<InvitationPreview>;
    accept(token: string): Promise<{ brandSlug: string }>;
}

// ── Analytics, SEO, reports, automation (legacy parity) ─────────────────

export interface Kpi {
    current: number;
    previous: number;
    delta: number | null;
}

export interface BreakdownRow {
    label: string;
    value: number;
    share: number;
}

export interface DashboardSummary {
    counts: { clients: number; websites: number; integrationsConnected: number; integrationsError: number; insightsPending: number; integrationsSimulated: number };
    /** Window used for KPIs: the N days (default 28) ending on the latest synced date. */
    window: { from: string; to: string; days: number } | null;
    /** True when the KPIs come from demo websites (synthetic data); the UI must label them. */
    simulated: boolean;
    kpis: {
        sessions: Kpi; conversions: Kpi; clicks: Kpi; impressions: Kpi;
        activeUsers: Kpi;
        /** null when the rows carry no engagement data. */
        engagementRate: Kpi | null;
        ctr: Kpi;
        avgPosition: Kpi;
    };
    sessionsTrend: SeriesPoint[];
    clicksTrend: SeriesPoint[];
    impressionsTrend: SeriesPoint[];
    /** GA4 sessions by channel / device in the window (empty when not available). */
    channels: BreakdownRow[];
    devices: BreakdownRow[];
    recentInsights: T.SeoInsight[];
    integrations: Array<T.Integration & { websiteName: string }>;
}

export interface SeoOverview {
    filters: { from: string; to: string; websiteId: string | null };
    totals: { sessions: number; conversions: number; clicks: number; impressions: number; ctr: number; avgPosition: number };
    previous: { sessions: number; clicks: number; impressions: number; conversions: number };
    clicksTrend: SeriesPoint[];
    sessionsTrend: SeriesPoint[];
    topQueries: Array<{ query: string; clicks: number; impressions: number; ctr: number; position: number }>;
    topPages: Array<{ path: string; sessions: number; conversions: number; conversionRate: number }>;
    simulated: boolean;
    /** GSC clicks by device / country in the range. */
    searchDevices: BreakdownRow[];
    searchCountries: BreakdownRow[];
    /** Queries with the largest click change vs the previous window. */
    movers: { gainers: QueryMover[]; decliners: QueryMover[] };
}

export interface QueryMover {
    query: string;
    clicks: number;
    prevClicks: number;
    impressions: number;
    change: number;
}

export interface AnalyticsApi {
    dashboard(brandId: T.ID, options?: { days?: number; websiteId?: T.ID | null }): Promise<DashboardSummary>;
    /** Earliest/latest metric date visible to the user, or null if there is no data. */
    dataRange(brandId: T.ID): Promise<{ from: string; to: string } | null>;
    seoOverview(brandId: T.ID, filters: { from: string; to: string; websiteId?: string | null }): Promise<SeoOverview>;
}

export interface GooglePropertyOption {
    id: string;
    name: string;
    account: string;
    /** Search Console: whether the property covers the website's URL. GA4 properties carry no URL (null). */
    coversWebsite: boolean | null;
}

export interface IntegrationsApi {
    /** True when connections are real (server-side). False in local mode, where everything is simulated. */
    live: boolean;
    list(brandId: T.ID): Promise<Array<T.Integration & { websiteName: string }>>;
    /** Local: creates a `pending` record. Real OAuth runs server-side (Phase 17). */
    connect(brandId: T.ID, websiteId: T.ID, provider: T.IntegrationProvider): Promise<T.Integration>;
    /** Live: Google's consent URL for one website. The app leaves for it; Google returns to the callback route. */
    startGoogle(brandId: T.ID, websiteId: T.ID, provider: T.IntegrationProvider): Promise<{ authorizationUrl: string }>;
    /** Live: properties the connected Google account can read. */
    googleProperties(brandId: T.ID, websiteId: T.ID, provider: T.IntegrationProvider): Promise<GooglePropertyOption[]>;
    /** Live: verified with Google before the connection counts as connected. One property per website. */
    selectGoogleProperty(brandId: T.ID, websiteId: T.ID, provider: T.IntegrationProvider, propertyId: string): Promise<void>;
    /** Local: simulated sync (no network). Live: reads from Google on the server. */
    sync(brandId: T.ID, id: T.ID): Promise<T.Integration>;
    disconnect(brandId: T.ID, id: T.ID): Promise<T.Integration>;
    /** Remove a disconnected/pending record. */
    remove(brandId: T.ID, id: T.ID): Promise<void>;
    /**
     * Finishes a Google sign-in started from a website's Integrations panel (live mode). The
     * server checks the one-time state, the PKCE verifier and that the same user started it;
     * the browser only forwards the query. Returns where to continue and whether a property must be chosen.
     */
    completeGoogleAuthorization(query: { state: string | null; code: string | null; error: string | null }): Promise<{ websiteId: T.ID; provider: T.IntegrationProvider; next: 'connected' | 'select_property'; returnPath: string }>;
}

export interface InsightFilters {
    status?: T.SeoInsightStatus | 'open';
    websiteId?: T.ID;
    type?: T.SeoInsightType;
    severity?: T.Severity;
}

export interface InsightsApi {
    list(brandId: T.ID, filters?: InsightFilters): Promise<T.SeoInsight[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.SeoInsight & { websiteName: string; domain: string | null; assignedAgentName: string | null; task: { id: T.ID; title: string; status: T.TaskStatus } | null }>;
    /** Runs the rule set over brand data; returns how many new insights were created. */
    generate(brandId: T.ID): Promise<{ created: number }>;
    setStatus(brandId: T.ID, id: T.ID, status: T.SeoInsightStatus, notes?: string | null): Promise<T.SeoInsight>;
    bulkSetStatus(brandId: T.ID, ids: T.ID[], status: 'reviewed' | 'dismissed'): Promise<{ updated: number }>;
}

export interface ReportsApi {
    preview(brandId: T.ID, filters: ReportFilters): Promise<ReportData>;
    /** Records the export (audit + automation event). File building happens client-side today. */
    recordExport(brandId: T.ID, format: 'csv' | 'pdf'): Promise<void>;
}

export interface AutomationState {
    connection: T.N8nConnection | null;
    deliveries: T.N8nDelivery[];
}

export interface AutomationApi {
    get(brandId: T.ID): Promise<AutomationState>;
    save(brandId: T.ID, input: { name: string; webhookUrl: string; events: T.N8nEvent[]; active?: boolean }): Promise<T.N8nConnection>;
    /** Local adapter never calls the network: records a `simulated` delivery. */
    test(brandId: T.ID): Promise<T.N8nDelivery>;
    clearDeliveries(brandId: T.ID): Promise<void>;
    disconnect(brandId: T.ID): Promise<void>;
}

// ── AI workforce ──────────────────────────────────────────────────────────

export interface AgentUsage {
    agentInstanceId: T.ID;
    runsToday: number;
    runsMonth: number;
    tokensMonth: number;
    /** Sum of runs with a known rate. */
    costMonthUsd: number;
    /** Runs whose model has no configured rate (cost unknown, not zero). */
    unpricedRunsMonth: number;
    budgetRemainingUsd: number;
}

export interface AgentUpdate {
    displayName?: string;
    active?: boolean;
    /** Admin: allow Client Users with the ai_chat permission to use this agent. */
    clientFacing?: boolean;
    model?: T.ModelRef;
    tools?: T.ToolKey[];
    limits?: Partial<T.AgentLimits>;
}

export interface ExecutionFilters {
    agentInstanceId?: T.ID;
    status?: T.ExecutionStatus;
    mode?: T.ExecutionMode;
    conversationId?: T.ID;
}

export interface AgentsApi {
    templates(): AgentTemplate[];
    list(brandId: T.ID): Promise<T.AgentInstance[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.AgentInstance>;
    /** Admin: create this brand's instance of a template (one per template). */
    provision(brandId: T.ID, templateKey: T.AgentTemplateKey): Promise<T.AgentInstance>;
    update(brandId: T.ID, id: T.ID, patch: AgentUpdate): Promise<T.AgentInstance>;
    instructionVersions(brandId: T.ID, id: T.ID): Promise<T.InstructionVersion[]>;
    /** Admin: save new instructions as the next version and make it active. */
    publishInstructions(brandId: T.ID, id: T.ID, input: { instructions: string; note: string }): Promise<T.InstructionVersion>;
    /** Admin: roll back/forward to an existing version. */
    activateVersion(brandId: T.ID, id: T.ID, versionId: T.ID): Promise<T.AgentInstance>;
    usage(brandId: T.ID): Promise<AgentUsage[]>;
    executions(brandId: T.ID, filters?: ExecutionFilters): Promise<T.AgentExecution[]>;
}

// ── Chat ──────────────────────────────────────────────────────────────────

export interface AttachmentInput {
    name: string;
    sizeBytes: number;
    mimeType: string;
    /** Extracted text for text files; null for binary files. */
    text: string | null;
}

export interface ConversationSummary extends T.Conversation {
    lastMessage: T.Message | null;
    messageCount: number;
}

export interface SendResult {
    message: T.Message;
    /** Agent replies and system notices produced by this send, in order. */
    replies: T.Message[];
}

export interface ChatSearchHit {
    conversationId: T.ID;
    conversationTitle: string;
    message: T.Message;
}

export interface ChatApi {
    list(brandId: T.ID, filter?: { kind?: T.ConversationKind; includeArchived?: boolean }): Promise<ConversationSummary[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.Conversation>;
    /** opts.websiteId scopes the conversation to one of the client's websites (agents then use only that website). */
    /**
     * opts.websiteId scopes the conversation to one website; opts.visibility (staff only) sets who may read it.
     * Client Users (ai_chat permission) can only open client_shared conversations with client-facing agents.
     */
    createDirect(brandId: T.ID, agentInstanceId: T.ID, title?: string, opts?: { websiteId?: T.ID | null; visibility?: T.ConversationVisibility }): Promise<T.Conversation>;
    createGroup(brandId: T.ID, input: { team: T.TeamKey; title?: string; websiteId?: T.ID | null; visibility?: T.ConversationVisibility }): Promise<T.Conversation>;
    /** Staff: change who may read a conversation (private ones only by their creator). */
    setVisibility(brandId: T.ID, id: T.ID, visibility: T.ConversationVisibility): Promise<T.Conversation>;
    messages(brandId: T.ID, conversationId: T.ID): Promise<T.Message[]>;
    send(brandId: T.ID, conversationId: T.ID, input: { body: string; attachments?: AttachmentInput[] }): Promise<SendResult>;
    /** Re-run the agent(s) for the user message a failed reply answered. */
    retry(brandId: T.ID, conversationId: T.ID, failedMessageId: T.ID): Promise<SendResult>;
    rename(brandId: T.ID, id: T.ID, title: string): Promise<T.Conversation>;
    archive(brandId: T.ID, id: T.ID, archived: boolean): Promise<T.Conversation>;
    search(brandId: T.ID, query: string): Promise<ChatSearchHit[]>;
    dismissProposal(brandId: T.ID, messageId: T.ID, proposalId: T.ID): Promise<T.Message>;
    /** Deterministic summary stored on the conversation. */
    summarize(brandId: T.ID, id: T.ID): Promise<T.Conversation>;
}

// ── Projects, tasks, approvals ────────────────────────────────────────────

export interface ProjectInput {
    name: string;
    description?: string;
    status?: T.Project['status'];
    websiteId?: T.ID | null;
    /** Share the project and its tasks (read-only) with the client's users. */
    clientVisible?: boolean;
}

export interface ProjectSummary extends T.Project {
    taskCounts: Record<T.TaskStatus, number>;
}

export interface TaskInput {
    projectId: T.ID;
    title: string;
    description?: string;
    status?: T.TaskStatus;
    priority?: T.TaskPriority;
    assignee?: T.Assignee;
    dueDate?: string | null;
}

export interface TaskFilters {
    projectId?: T.ID;
    status?: T.TaskStatus;
    agentInstanceId?: T.ID;
    userId?: T.ID;
}

export interface WorkApi {
    projects(brandId: T.ID): Promise<ProjectSummary[]>;
    createProject(brandId: T.ID, input: ProjectInput): Promise<T.Project>;
    updateProject(brandId: T.ID, id: T.ID, input: Partial<ProjectInput>): Promise<T.Project>;
    /** Admin only; deletes the project's tasks. */
    removeProject(brandId: T.ID, id: T.ID): Promise<void>;
    tasks(brandId: T.ID, filters?: TaskFilters): Promise<T.Task[]>;
    createTask(brandId: T.ID, input: TaskInput): Promise<T.Task>;
    updateTask(brandId: T.ID, id: T.ID, input: Partial<Omit<TaskInput, 'projectId'>> & { projectId?: T.ID }): Promise<T.Task>;
    removeTask(brandId: T.ID, id: T.ID): Promise<void>;
    approvals(brandId: T.ID, filters?: { status?: T.ApprovalStatus }): Promise<T.ApprovalRequest[]>;
    requestApproval(brandId: T.ID, input: { kind: T.ApprovalKind; title: string; summary: string; payload?: Record<string, string>; taskId?: T.ID | null }): Promise<T.ApprovalRequest>;
    /** Admins decide; nobody can approve a request they raised themselves. */
    decideApproval(brandId: T.ID, id: T.ID, decision: 'approved' | 'rejected', note: string): Promise<T.ApprovalRequest>;
    cancelApproval(brandId: T.ID, id: T.ID): Promise<T.ApprovalRequest>;
    /** Turn an agent proposal into a task or approval request (human action). */
    applyProposal(brandId: T.ID, messageId: T.ID, proposalId: T.ID): Promise<{ kind: 'task' | 'approval'; id: T.ID }>;
    /** Comments on a task: staff, or Client Users on client-visible projects. */
    comments(brandId: T.ID, taskId: T.ID): Promise<Array<T.TaskComment & { authorName: string }>>;
    /** Staff with write access, or Client Users holding comment_tasks on a client-visible project. */
    addComment(brandId: T.ID, taskId: T.ID, body: string): Promise<T.TaskComment>;
}

// ── SEO intelligence ─────────────────────────────────────────────────────

export interface AuditOverview {
    websiteId: T.ID;
    date: string;
    simulated: boolean;
    pagesCrawled: number;
    score: number;
    formula: string;
    lines: Array<{ code: string; label: string; severity: T.Severity; count: number; share: number; deduction: number }>;
    distribution: Array<{ category: T.AuditCategory; label: string; issues: number; pages: number }>;
    trend: SeriesPoint[];
    lab: T.SiteAudit['lab'];
    competitors: T.SiteAudit['competitors'];
}

export interface IntelligenceOverview {
    anomalies: Anomaly[];
    opportunities: Opportunity[];
    comparison: WebsiteComparisonRow[];
    /** Latest audit per website in scope (local: simulated demo audits only). */
    audits: AuditOverview[];
    /** Open content-gap insights. */
    contentGaps: T.SeoInsight[];
    /** Open insights ordered by priority, then severity. */
    recommendations: T.SeoInsight[];
    simulated: boolean;
}

export interface IntelligenceApi {
    overview(brandId: T.ID, filters: { from: string; to: string; websiteId?: T.ID | null }): Promise<IntelligenceOverview>;
    /** Opens a chat with the SEO Manager seeded with the insight. Requires write access. */
    discussInsight(brandId: T.ID, insightId: T.ID): Promise<{ conversationId: T.ID }>;
}

// ── Web Studio ───────────────────────────────────────────────────────────

export interface StudioApi {
    list(brandId: T.ID, filter?: { stage?: T.WebChangeStage; websiteId?: T.ID }): Promise<T.WebChange[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
    create(brandId: T.ID, input: { websiteId: T.ID; title: string; brief: string }): Promise<T.WebChange>;
    /** Web Design Agent drafts the design proposal (simulated locally). */
    runDesign(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
    /** Web Development Agent drafts the implementation proposal from the design. */
    runDevelopment(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
    toggleChecklist(brandId: T.ID, id: T.ID, key: string): Promise<T.WebChange>;
    /** Creates a deploy_change approval request; checklist must be complete. */
    requestRelease(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
    /** Admin: record the release once the approval is approved. Local mode deploys nothing. */
    markReleased(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
    cancel(brandId: T.ID, id: T.ID): Promise<T.WebChange>;
}

// ── Knowledge ─────────────────────────────────────────────────────────────

export interface KnowledgeInput {
    title: string;
    kind: T.KnowledgeKind;
    content: string;
    tags?: string[];
}

export interface KnowledgeApi {
    list(brandId: T.ID, filter?: { kind?: T.KnowledgeKind; query?: string }): Promise<T.KnowledgeDocument[]>;
    get(brandId: T.ID, id: T.ID): Promise<T.KnowledgeDocument>;
    create(brandId: T.ID, input: KnowledgeInput): Promise<T.KnowledgeDocument>;
    update(brandId: T.ID, id: T.ID, input: Partial<KnowledgeInput>): Promise<T.KnowledgeDocument>;
    remove(brandId: T.ID, id: T.ID): Promise<void>;
    /** Text files only in local mode; binary goes to Supabase Storage in Phase 17. */
    upload(brandId: T.ID, file: AttachmentInput): Promise<T.KnowledgeDocument>;
    /** Ranked passages (same retrieval agents use). */
    search(brandId: T.ID, query: string): Promise<RetrievalHit[]>;
    /** Save a chat attachment as a knowledge document. */
    saveAttachment(brandId: T.ID, messageId: T.ID, attachmentId: T.ID): Promise<T.KnowledgeDocument>;
}

// ── AI providers (connection manager, routing, usage) ────────────────────

export interface AiAccess {
    /** Agency staff: create, edit, rotate, disable and remove connections; curate the model catalog. */
    canManageConnections: boolean;
    /** Brand admins: assign connections and models to this brand's agents; brand routing policy. */
    canAssign: boolean;
    /** Admins see all brand usage; other staff see their own requests. */
    canViewAllUsage: boolean;
}

export interface AiConnectionView extends AI.AiConnection {
    scope: 'organization' | 'brand';
    assignedAgents: Array<{ agentInstanceId: T.ID; name: string; brandId: T.ID }>;
}

export interface AiConnectionInput {
    provider: AI.AiProviderCode;
    scope: 'organization' | 'brand';
    displayName: string;
    /** Logical server-side secret slot name (e.g. ANTHROPIC_API_KEY). Never the key itself. */
    credentialReference?: string | null;
    apiOrganization?: string | null;
    apiProject?: string | null;
    defaultModel?: string | null;
    maxOutputTokens?: number;
    monthlyBudgetUsd?: number | null;
    maxCostPerRequestUsd?: number | null;
    monthlyRequestLimit?: number | null;
    enabled?: boolean;
}

export type AiConnectionPatch = Partial<Omit<AiConnectionInput, 'provider' | 'scope'>>;

export interface AiConnectionTestView {
    connectionId: T.ID;
    ok: boolean;
    status: AI.ConnectionStatus;
    errorCategory: AI.AIErrorCategory | null;
    message: string;
    modelsReported: number;
    latencyMs: number;
    testedAt: T.ISODate;
    /** false when no server test could run (local mode). The status is then left unchanged. */
    ranOnServer: boolean;
}

export interface AiModelInput {
    id?: T.ID;
    provider: AI.AiProviderCode;
    modelId: string;
    displayName: string;
    capabilities: AI.Capability[];
    contextWindow?: number | null;
    maxOutputTokens?: number | null;
    active?: boolean;
    /** Prices only with a source and verification date (USD per million tokens). */
    inputUsdPerMTok?: number | null;
    outputUsdPerMTok?: number | null;
    pricingSource?: string | null;
}

export interface AiAssignmentInput {
    connectionId: T.ID;
    modelId: string;
    temperature?: number | null;
    fallbackPolicy: AI.FallbackPolicy;
    fallbackConnectionId?: T.ID | null;
    fallbackModelId?: string | null;
    enabled?: boolean;
}

export interface AiAssignmentView extends AI.AiAgentAssignment {
    agentName: string;
    connectionName: string;
    connectionStatus: AI.ConnectionStatus;
    /** Why runs may fail or be limited with this configuration (shown before saving takes effect). */
    warnings: string[];
}

export type AiPolicyPatch = Partial<Pick<AI.AiRoutingPolicy, 'defaultConnectionId' | 'defaultModel' | 'allowCrossProviderFallback' | 'monthlyBudgetUsd' | 'perUserMonthlyBudgetUsd' | 'maxCostPerRequestUsd' | 'monthlyRequestLimit' | 'monthlyTokenLimit'>>;

export interface AiUsageRow {
    key: string;
    label: string;
    requests: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    /** Sum over requests with a verified price; null when none were priced. */
    estimatedCostUsd: number | null;
    /** Requests whose cost is unknown (no verified price). */
    unpriced: number;
}

export interface AiUsageSummary {
    window: { from: string; to: string };
    scope: 'brand' | 'own';
    totals: AiUsageRow;
    byProvider: AiUsageRow[];
    byModel: AiUsageRow[];
    byAgent: AiUsageRow[];
    byUser: AiUsageRow[];
    daily: Array<{ date: string; requests: number; tokens: number; failures: number }>;
    recent: AI.AiUsageEvent[];
}

export interface AiProvidersApi {
    providers(): AI.AiProviderInfo[];
    access(brandId: T.ID): Promise<AiAccess>;
    connections(brandId: T.ID): Promise<AiConnectionView[]>;
    connection(brandId: T.ID, id: T.ID): Promise<AiConnectionView>;
    createConnection(brandId: T.ID, input: AiConnectionInput): Promise<AiConnectionView>;
    updateConnection(brandId: T.ID, id: T.ID, patch: AiConnectionPatch): Promise<AiConnectionView>;
    /** Point the connection at another server-side secret slot; resets verification. */
    rotateCredential(brandId: T.ID, id: T.ID, credentialReference: string): Promise<AiConnectionView>;
    removeConnection(brandId: T.ID, id: T.ID): Promise<void>;
    /** Server-side, lowest-cost verification (model listing). Never returns the credential. */
    testConnection(brandId: T.ID, id: T.ID): Promise<AiConnectionTestView>;
    healthChecks(brandId: T.ID, connectionId: T.ID): Promise<AI.AiHealthCheck[]>;
    models(brandId: T.ID): Promise<AI.AiModel[]>;
    saveModel(brandId: T.ID, input: AiModelInput): Promise<AI.AiModel>;
    assignments(brandId: T.ID): Promise<AiAssignmentView[]>;
    assign(brandId: T.ID, agentInstanceId: T.ID, input: AiAssignmentInput): Promise<AiAssignmentView>;
    unassign(brandId: T.ID, agentInstanceId: T.ID): Promise<void>;
    policies(brandId: T.ID): Promise<{ organization: AI.AiRoutingPolicy | null; brand: AI.AiRoutingPolicy | null }>;
    updatePolicy(brandId: T.ID, level: 'organization' | 'brand', patch: AiPolicyPatch): Promise<AI.AiRoutingPolicy>;
    usage(brandId: T.ID, filters?: { from?: string; to?: string }): Promise<AiUsageSummary>;
    audit(brandId: T.ID): Promise<AI.AiAuditEvent[]>;
}

// ── Users, roles and invitations (migration 0009) ─────────────────────────

export type PlatformRoleKey = 'super_admin' | 'admin' | 'client_user' | 'staff';

export interface UserMembershipView {
    kind: 'agency' | 'client';
    agencyId: T.ID;
    agencyName: string;
    brandId: T.ID | null;
    brandName: string | null;
    membershipId: T.ID;
    role: string;
    roleLabel: string;
    permissions: T.ClientPermission[];
}

export interface UserView {
    id: T.ID;
    name: string;
    email: string;
    status: 'active' | 'suspended';
    isSuperAdmin: boolean;
    /** Only memberships inside the caller's authority. */
    memberships: UserMembershipView[];
}

export interface AgencyInvitationView {
    id: T.ID;
    agencyId: T.ID;
    email: string;
    role: 'agency_admin' | 'agency_manager';
    status: 'pending' | 'sent' | 'accepted' | 'expired' | 'revoked' | 'failed';
    expiresAt: T.ISODate;
    createdAt: T.ISODate;
}

export interface PlatformAuditView {
    id: T.ID;
    actorName: string;
    action: string;
    targetType: string;
    targetName: string | null;
    agencyName: string | null;
    createdAt: T.ISODate;
}

export interface UsersApi {
    /** Super Admin: all users (optionally one agency). Admin: users of an agency they administer. */
    list(filter: { agencyId?: T.ID; query?: string; role?: PlatformRoleKey; status?: 'active' | 'suspended'; page?: number; pageSize?: number }): Promise<{ users: UserView[]; total: number }>;
    /** Super Admin only; never yourself; revoke Super Admin first. */
    setSuspended(userId: T.ID, suspended: boolean): Promise<UserView>;
    /** Super Admin only. */
    grantSuperAdmin(userId: T.ID): Promise<void>;
    /** Super Admin only; never the last Super Admin. */
    revokeSuperAdmin(userId: T.ID): Promise<void>;
    /** Super Admin only: Admins cannot create Admins. */
    assignAgencyRole(agencyId: T.ID, userId: T.ID, role: T.AgencyRole): Promise<void>;
    revokeAgencyRole(agencyId: T.ID, userId: T.ID): Promise<void>;
    /** Super Admin only. Local mode returns a dev accept link instead of sending email. */
    inviteAgencyUser(agencyId: T.ID, input: { email: string; role: 'agency_admin' | 'agency_manager' }): Promise<{ invitation: AgencyInvitationView; devAcceptPath?: string }>;
    agencyInvitations(agencyId: T.ID): Promise<AgencyInvitationView[]>;
    revokeAgencyInvitation(invitationId: T.ID): Promise<void>;
    acceptAgencyInvitation(token: string): Promise<{ agencySlug: string }>;
    /** Client admins: set a Client User's explicit permissions. */
    setClientPermissions(brandId: T.ID, membershipId: T.ID, permissions: T.ClientPermission[]): Promise<void>;
    /** Super Admin: all events; Admin: events of agencies they administer. */
    audit(filter?: { agencyId?: T.ID }): Promise<PlatformAuditView[]>;
    /** Where this user should land after sign-in. */
    home(): Promise<{ path: string; reason: 'super_admin' | 'admin' | 'client_user' | 'member' | 'none' }>;
}

/** The full API bound to one signed-in user. Extended phase by phase. */
export interface DemoApi {
    /** Whether this client has the local VCA demo dataset, and how many demo-owned rows exist. */
    status(brandId: T.ID): Promise<{ available: boolean; rows: number; endDate: string | null }>;
    /** Admin only: delete and re-create the demo-owned rows of this client. User records are kept. */
    reset(brandId: T.ID): Promise<{ removed: number; created: number }>;
}

export interface BrandApi {
    workspace: WorkspaceApi;
    agencies: AgenciesApi;
    users: UsersApi;
    clients: ClientsApi;
    websites: WebsitesApi;
    members: MembersApi;
    invitations: InvitationsApi;
    analytics: AnalyticsApi;
    integrations: IntegrationsApi;
    insights: InsightsApi;
    reports: ReportsApi;
    automation: AutomationApi;
    agents: AgentsApi;
    chat: ChatApi;
    work: WorkApi;
    intelligence: IntelligenceApi;
    studio: StudioApi;
    knowledge: KnowledgeApi;
    ai: AiProvidersApi;
    demo: DemoApi;
}

export interface Backend {
    auth: AuthApi;
    /** API bound to the current session's user. Throws AuthError when signed out. */
    api(): BrandApi;
    /** Change notifications (local adapter: table writes; Supabase: Realtime). */
    subscribe(listener: (topic: string) => void): () => void;
}
