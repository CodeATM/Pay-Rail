import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMAIL_TEMPLATE_TYPES,
  SendEmailTemplateForType,
  templateFileNameForEvent,
  type EmailTemplateType,
  type IEmailDataByType,
} from "./index";
import { getEmailWorkerConfig, renderEmailEvent } from "./worker";

interface ParsedArgs {
  help: boolean;
  list: boolean;
  all: boolean;
  serve: boolean;
  outDir: string;
  port: number;
  templates: EmailTemplateType[];
}

const TEMPLATE_BY_FILE = new Map<string, EmailTemplateType>(
  EMAIL_TEMPLATE_TYPES.map((type) => [templateFileNameForEvent(type), type]),
);

const SAMPLE_DATA: { [K in EmailTemplateType]: IEmailDataByType[K] } = {
  "auth.email_verification": { verificationToken: "VERIFY1", firstName: "Ada" },
  "auth.password_reset": { resetToken: "RESET01", firstName: "Ada" },
  "business.registration_confirmation": {
    businessName: "Acme Payments",
    businessEmail: "ops@acme.example",
    environment: "sandbox",
    status: "active",
  },
  "business.member_invitation": {
    token: "SAMPLETOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    businessName: "Acme Payments",
    inviterName: "Ada Lovelace",
    role: "admin",
    expiresAt: new Date().toISOString(),
  },
  "auth.login_notification": {
    occurredAt: new Date().toISOString(),
    ipAddress: "203.0.113.10",
    userAgent: "PayRail Web/1.0",
  },
  "auth.security_notification": {
    title: "Security settings changed",
    message: "Your multi-factor authentication settings were updated.",
    occurredAt: new Date().toISOString(),
  },
};

function printUsage(): void {
  console.log(
    [
      "Preview PayRail notification-worker React Email templates.",
      "",
      "Usage:",
      "  npm run email:dev",
      "  npm run email:preview -- --serve",
      "  npm run email:preview -- --list",
      "  npm run email:preview -- <template-file-name>",
      "  npm run email:preview -- --all",
      "",
      `Available: ${[...TEMPLATE_BY_FILE.keys()].join(", ")}`,
    ].join("\n"),
  );
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    help: argv.includes("--help") || argv.includes("-h"),
    list: argv.includes("--list"),
    all: argv.includes("--all"),
    serve: argv.includes("--serve"),
    outDir: "email-previews",
    port: 8920,
    templates: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--out-dir") parsed.outDir = argv[++index] ?? parsed.outDir;
    if (arg === "--port") parsed.port = Number(argv[++index] ?? parsed.port);
    if (arg.startsWith("--")) continue;
    const type = TEMPLATE_BY_FILE.get(arg);
    if (type) parsed.templates.push(type);
  }

  return parsed;
}

function sampleEvent(templateType: EmailTemplateType) {
  return SendEmailTemplateForType(
    templateType,
    ["preview@payrail.local"],
    SAMPLE_DATA[templateType],
    { liveMode: false },
  );
}

async function renderOne(templateType: EmailTemplateType, outDir: string) {
  const config = getEmailWorkerConfig();
  const rendered = await renderEmailEvent(sampleEvent(templateType), config);
  const name = templateFileNameForEvent(templateType);

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `${name}.html`), rendered.html, "utf8");
  await writeFile(path.join(outDir, `${name}.txt`), rendered.text, "utf8");
  await writeFile(path.join(outDir, `${name}.subject.txt`), rendered.subject, "utf8");
  return rendered;
}

async function servePreviews(outDir: string, port: number): Promise<void> {
  const server = http.createServer(async (req, res) => {
    const requested = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
    const fileName = requested === "/" ? "index.html" : requested.replace(/^\/+/, "");
    if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
      res.writeHead(400).end("Invalid path");
      return;
    }
    try {
      const body = await readFile(path.join(outDir, fileName));
      res.writeHead(200, {
        "content-type": fileName.endsWith(".html") ? "text/html" : "text/plain",
      });
      res.end(body);
    } catch {
      res.writeHead(404).end("Not found");
    }
  });

  server.listen(port, () => {
    console.log(`Email previews available at http://localhost:${port}`);
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  if (args.list) {
    for (const type of EMAIL_TEMPLATE_TYPES) {
      console.log(`${templateFileNameForEvent(type)} -> ${type}`);
    }
    return;
  }

  const requested = args.all ? [...EMAIL_TEMPLATE_TYPES] : args.templates;
  if (requested.length === 0) {
    if (args.serve) {
      await servePreviews(args.outDir, args.port);
      return;
    }
    printUsage();
    return;
  }

  for (const type of requested) {
    const rendered = await renderOne(type, args.outDir);
    console.log(`${templateFileNameForEvent(type)}: ${rendered.subject}`);
  }

  if (args.serve) await servePreviews(args.outDir, args.port);
}

const invokedDirectly = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;
if (invokedDirectly) {
  await main();
}
