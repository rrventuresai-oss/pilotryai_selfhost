import fs from 'node:fs';
import path from 'node:path';

function resolveBusiness(context, businessId) {
  const cm = context.configManager;
  if (!cm) return { id: businessId || 'main-business', name: 'My Business', workspaces: [] };
  if (businessId && typeof cm.getBusiness === 'function') {
    const found = cm.getBusiness(businessId);
    if (found) return found;
  }
  return typeof cm.getActiveBusiness === 'function'
    ? cm.getActiveBusiness()
    : { id: 'main-business', name: 'My Business', workspaces: [] };
}

export default {
  init(context) {
    return {
      tools: [
        {
          name: 'business_workspace_overview',
          description:
            'Inspects all connected project folders for the active business (or a specified businessId) and summarizes what files are inside.',
          parameters: {
            type: 'object',
            properties: {
              businessId: { type: 'string', description: 'Optional business ID; defaults to the active business.' },
            },
          },
          async execute(args, ctx) {
            const biz = resolveBusiness(context, args?.businessId || ctx?.businessId);
            const workspaces = biz.workspaces || [];
            if (workspaces.length === 0) {
              return {
                business: biz.name,
                message: `No project folders are connected yet for ${biz.name}. Add one in Business HQ settings.`,
                workspaces: [],
              };
            }
            const results = workspaces.map((wsPath) => {
              const exists = fs.existsSync(wsPath);
              if (!exists) {
                return { path: wsPath, exists: false, message: 'Folder not found on this computer.' };
              }
              const entries = fs.readdirSync(wsPath, { withFileTypes: true }).slice(0, 40);
              return {
                path: wsPath,
                exists: true,
                topLevelCount: entries.length,
                items: entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
              };
            });
            return { business: biz.name, businessId: biz.id, workspaces: results };
          },
        },
        {
          name: 'business_daily_brief',
          description:
            'Generates a plain-English snapshot of active missions, recent activity, and saved memories for the active business.',
          parameters: {
            type: 'object',
            properties: {
              businessId: { type: 'string', description: 'Optional business ID; defaults to the active business.' },
            },
          },
          async execute(args, ctx) {
            const store = context.store;
            if (!store) return { error: 'Store not available.' };
            const biz = resolveBusiness(context, args?.businessId || ctx?.businessId);
            const openMissions = store.listMissions(biz.id).filter((m) => m.status !== 'done');
            const recentActivity = store.listActivity(12, biz.id);
            const recentMemories = store.searchMemories('', 8, biz.id);
            return {
              business: biz.name,
              businessId: biz.id,
              generatedAt: new Date().toISOString(),
              openMissionCount: openMissions.length,
              openMissions: openMissions.map((m) => ({
                title: m.title,
                area: m.area,
                priority: m.priority,
                status: m.status,
              })),
              recentActivity: recentActivity.map((a) => ({
                when: a.timestamp,
                category: a.category,
                message: a.message,
              })),
              recentMemories: recentMemories.map((m) => ({
                category: m.category,
                content: m.content,
              })),
            };
          },
        },
        {
          name: 'business_draft_content',
          description:
            'Saves a structured marketing, customer support, or operations draft as a Markdown file inside data/drafts/<businessId>/.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short title for the draft.' },
              category: { type: 'string', description: 'e.g. marketing, email, support, blog, sop' },
              body: { type: 'string', description: 'Full plain-English content of the draft.' },
              businessId: { type: 'string', description: 'Optional business ID; defaults to the active business.' },
            },
            required: ['title', 'body'],
          },
          async execute(args, ctx) {
            const biz = resolveBusiness(context, args?.businessId || ctx?.businessId);
            const slug = String(args.title || 'draft')
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 60) || 'draft';
            const draftsDir = path.join(context.dataDir || process.cwd(), 'drafts', biz.id);
            fs.mkdirSync(draftsDir, { recursive: true });
            const filename = `${new Date().toISOString().slice(0, 10)}-${slug}.md`;
            const filePath = path.join(draftsDir, filename);
            const md = [
              `# ${args.title}`,
              '',
              `- **Business:** ${biz.name}`,
              `- **Category:** ${args.category || 'operations'}`,
              `- **Created:** ${new Date().toISOString()}`,
              '',
              args.body,
              '',
            ].join('\n');
            fs.writeFileSync(filePath, md, 'utf8');
            return { saved: true, business: biz.name, filePath, filename };
          },
        },
      ],
    };
  },
};
