import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { type AssetResource, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { act, render } from "../../../test/render";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { pullRequestMarkdownExtensions } from "./pullRequestMarkdown.logic";

const openLink = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => openLink }));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  isPreviewAvailableFor: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return { _tag: "Loading" };
  },
}));

function setup() {
  requested.length = 0;
}

async function renderBody(
  host: string,
  options: { lineBreaks?: boolean; repository?: string; text?: string } = {},
) {
  const { repository = null, text = "first line\nsecond line", ...props } = options;
  const context = {
    extensions: {},
    lineBreaks: sourceControlClients.get(host).hardLineBreaks ?? false,
    threadRef: null,
    repository,
  };
  return render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text={text}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
        {...props}
      />
    </PullRequestMarkdownContext>,
  );
}

it.each(["github", "forgejo", "azure-devops"])("%s breaks a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(1);
});

it.each(["gitlab", "bitbucket", "gitcafe", "unknown"])(
  "%s joins a single newline",
  async (host) => {
    await using screen = await renderBody(host);
    await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
    expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
  },
);

it("lets text the host did not write opt out of the host's breaks", async () => {
  await using screen = await renderBody("github", { lineBreaks: false });
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
});

it("keeps issue and PR paths out of the viewer's workspace", async () => {
  setup();
  const environmentId = EnvironmentId.make("local");
  await using screen = await render(
    <PullRequestMarkdown
      text={[
        "Check `~/.agents/skills` and `~/.cursor/skills`, then /tmp/example.ts.",
        "[local](src/main.ts) and [online](https://example.com/docs)",
        "![screenshot](./shot.png)",
      ].join("\n\n")}
      cwd="/repo"
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make("review") }}
    />,
  );
  await expect.element(screen.getByRole("link", { name: "online" })).toBeInTheDocument();
  expect(screen.container.textContent).toContain(
    "Check ~/.agents/skills and ~/.cursor/skills, then /tmp/example.ts.",
  );
  expect(screen.container.querySelectorAll("a")).toHaveLength(1);
  expect(requested.some((resource) => resource?._tag === "media-file")).toBe(false);
});

it("loads the body's host media in the pull request's repository, not the checkout's", async () => {
  setup();
  const image = "https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422";
  const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  await using _screen = await renderBody("github", {
    repository: "enterprise/private",
    text: `![shot](${image})\n\n${video}`,
  });
  await vi.waitFor(() =>
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("7195f963"),
          repository: "enterprise/private",
        }),
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("2f8c1a90"),
          repository: "enterprise/private",
        }),
      ]),
    ),
  );
});

it("opens the original of an attachment that will not play where Open links in says", async () => {
  openLink.mockClear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };
  const environmentId = EnvironmentId.make("local");
  const url = "https://example.com/recording.mp4";
  await using screen = await render(
    <PullRequestMarkdown
      text={url}
      cwd="/repo"
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make("review") }}
    />,
  );
  await act(() => screen.container.querySelector("video")!.dispatchEvent(new Event("error")));
  const link = screen.getByRole("link", { name: "Open original" });
  await act(() => (link.element() as HTMLAnchorElement).click());
  expect(openLink.mock.calls.map(([opened]) => opened)).toEqual([url]);
});

it("links a bare reference the app cannot place as the issue URL, which the host sends on to a pull request", async () => {
  const context = {
    extensions: pullRequestMarkdownExtensions({
      provider: "github",
      url: "https://github.com/owner/repo/pull/8",
    }),
    lineBreaks: false,
    threadRef: null,
    repository: null,
  };
  await using screen = await render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text="Fixes #12"
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
      />
    </PullRequestMarkdownContext>,
  );
  const link = screen.getByRole("link", { name: "#12" });
  await expect.element(link).toHaveAttribute("href", "https://github.com/owner/repo/issues/12");
});

it("keeps footnote links inside their own comment when lifted media splits the bodies", async () => {
  const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  const body = (note: string) => `Claim[^1].\n\n${video}\n\nMore.\n\n[^1]: ${note}`;
  await using screen = await render(
    <>
      {["First note", "Second note"].map((note) => (
        <PullRequestMarkdown
          key={note}
          text={body(note)}
          cwd="/repo"
          environmentId={EnvironmentId.make("local")}
        />
      ))}
    </>,
  );
  const second = screen.container.querySelectorAll<HTMLElement>("[data-image-gallery]")[1]!;
  const scrolled: Element[] = [];
  const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
    this: Element,
  ) {
    scrolled.push(this);
  });
  try {
    second.querySelector<HTMLElement>("a[data-footnote-ref]")!.click();
    second.querySelector<HTMLElement>("a[data-footnote-backref]")!.click();
  } finally {
    scrollIntoView.mockRestore();
  }
  expect(scrolled).toHaveLength(2);
  expect(scrolled[0]!.textContent).toContain("Second note");
  expect(scrolled[1]).toBe(second.querySelector("a[data-footnote-ref]"));
});
