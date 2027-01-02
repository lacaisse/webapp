// SPDX-License-Identifier: AGPL-3.0-or-later
// The sender with its real provider code; only `fetch` is replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { sendEmail } from "./send";

const TOKEN = "lm_testtoken0123456789";
const KEY = "re_test_key_0123456789";
const fetchMock = vi.fn<typeof fetch>();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const EMAIL = {
  to: "member@example.org",
  subject: "Hello",
  text: "Hi there",
  html: "<p>Hi there</p>",
  replyTo: "billing@example.org",
};

const request = () => {
  const [url, init] = fetchMock.mock.calls[0];
  return {
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)),
  };
};

const failure = async () => {
  const error = await sendEmail(EMAIL).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("EMAIL_FROM", "La Caisse <noreply@example.org>");
  vi.stubEnv("LETTERMINT_API_TOKEN", "");
  vi.stubEnv("LETTERMINT_BASE_URL", "");
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("RESEND_BASE_URL", "");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("without a provider", () => {
  it("throws and sends nothing", async () => {
    await expect(sendEmail(EMAIL)).rejects.toThrow("LETTERMINT_API_TOKEN is not set");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe.each([
  ["Lettermint", "LETTERMINT_API_TOKEN", TOKEN],
  ["Resend", "RESEND_API_KEY", KEY],
])("input checks (%s)", (_name, variable, value) => {
  beforeEach(() => vi.stubEnv(variable, value));

  it("needs a text or an html body", async () => {
    await expect(sendEmail({ to: "a@example.org", subject: "x" })).rejects.toThrow(
      "sendEmail requires `text` or `html`",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("needs EMAIL_FROM only when the email has no sender of its own", async () => {
    vi.stubEnv("EMAIL_FROM", "");
    await expect(sendEmail(EMAIL)).rejects.toThrow("EMAIL_FROM is not set");
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(json(200, { id: "1", message_id: "1" }));
    await sendEmail({ ...EMAIL, from: "Fund <hello@fund.example>" });
    expect(request().body.from).toBe("Fund <hello@fund.example>");
  });
});

describe("Lettermint", () => {
  beforeEach(() => vi.stubEnv("LETTERMINT_API_TOKEN", TOKEN));

  it.each(["", KEY])("sends the email when its token is set (Resend key: '%s')", async (key) => {
    vi.stubEnv("RESEND_API_KEY", key);
    fetchMock.mockResolvedValue(json(202, { message_id: "msg-1", status: "pending" }));

    await expect(sendEmail(EMAIL)).resolves.toEqual({ id: "msg-1" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, method, headers, body } = request();
    expect(url).toBe("https://api.lettermint.co/v1/send");
    expect(method).toBe("POST");
    expect(headers.get("x-lettermint-token")).toBe(TOKEN);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("idempotency-key")).toBe(false);
    expect(body).toEqual({
      from: "La Caisse <noreply@example.org>",
      to: ["member@example.org"],
      subject: "Hello",
      text: "Hi there",
      html: "<p>Hi there</p>",
      reply_to: ["billing@example.org"],
    });
  });

  it("leaves out what the email does not have", async () => {
    fetchMock.mockResolvedValue(json(202, { message_id: "msg-1", status: "pending" }));
    await sendEmail({ to: ["a@example.org", "b@example.org"], subject: "x", text: "only text" });
    expect(request().body).toEqual({
      from: "La Caisse <noreply@example.org>",
      to: ["a@example.org", "b@example.org"],
      subject: "x",
      text: "only text",
    });
  });

  it.each(["", "  \n ", "ab"])("leaves out a text that is too short: %j", async (text) => {
    fetchMock.mockResolvedValue(json(202, { message_id: "msg-1", status: "pending" }));
    await sendEmail({ ...EMAIL, text });
    expect(request().body).not.toHaveProperty("text");
    expect(request().body.html).toBe(EMAIL.html);
  });

  it.each(["", "  \n ", "ab"])("leaves out an html that is too short: %j", async (html) => {
    fetchMock.mockResolvedValue(json(202, { message_id: "msg-1", status: "pending" }));
    await sendEmail({ ...EMAIL, html });
    expect(request().body).not.toHaveProperty("html");
    expect(request().body.text).toBe(EMAIL.text);
  });

  it("throws without a request when both bodies are too short", async () => {
    await expect(sendEmail({ ...EMAIL, text: "ab", html: " " })).rejects.toThrow(
      "at least 3 characters",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses LETTERMINT_BASE_URL", async () => {
    vi.stubEnv("LETTERMINT_BASE_URL", "http://127.0.0.1:9/v1");
    fetchMock.mockResolvedValue(json(202, { message_id: "msg-1", status: "pending" }));
    await sendEmail(EMAIL);
    expect(request().url).toBe("http://127.0.0.1:9/v1/send");
  });

  it.each([
    [
      json(422, { message: "The data was invalid.", errors: { from: ["Domain not verified."] } }),
      "Lettermint error: The data was invalid. Domain not verified.",
    ],
    [
      json(401, { error: { code: "UNAUTHORIZED", message: "Invalid token" } }),
      "Lettermint error: Invalid token",
    ],
    [
      new Response("<html>", { status: 502, headers: { "Content-Type": "text/html" } }),
      "Lettermint error: The Lettermint API answered with HTTP 502 and a body that is not JSON (text/html).",
    ],
    [json(202, { status: "pending" }), "Lettermint returned no message ID"],
  ])("throws the reason of a failure, once and without the token (%#)", async (response, expected) => {
    fetchMock.mockResolvedValue(response);
    const message = await failure();
    expect(message).toBe(expected);
    expect(message).not.toContain(TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws when the provider cannot be reached, and does not try Resend", async () => {
    vi.stubEnv("RESEND_API_KEY", KEY);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    expect(await failure()).toBe("Lettermint error: Could not reach the Lettermint API: fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not show a malformed token", async () => {
    vi.stubEnv("LETTERMINT_API_TOKEN", "lm_bad token");
    expect(await failure()).not.toContain("lm_bad");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Resend (temporary)", () => {
  beforeEach(() => vi.stubEnv("RESEND_API_KEY", KEY));

  it("sends the email while the Lettermint token is unset", async () => {
    fetchMock.mockResolvedValue(json(200, { id: "re-1" }));

    await expect(sendEmail(EMAIL)).resolves.toEqual({ id: "re-1" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, method, headers, body } = request();
    expect(url).toBe("https://api.resend.com/emails");
    expect(method).toBe("POST");
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(body).toEqual({
      from: "La Caisse <noreply@example.org>",
      to: "member@example.org",
      subject: "Hello",
      text: "Hi there",
      html: "<p>Hi there</p>",
      reply_to: "billing@example.org",
    });
  });

  it("sends the email when the Lettermint token is only whitespace", async () => {
    vi.stubEnv("LETTERMINT_API_TOKEN", " \n ");
    fetchMock.mockResolvedValue(json(200, { id: "re-1" }));
    await expect(sendEmail(EMAIL)).resolves.toEqual({ id: "re-1" });
    expect(request().url).toBe("https://api.resend.com/emails");
  });

  it("passes an empty text on as it is", async () => {
    fetchMock.mockResolvedValue(json(200, { id: "re-1" }));
    await sendEmail({ ...EMAIL, text: "" });
    expect(request().body).toMatchObject({ text: "", html: EMAIL.html });
  });

  it("uses RESEND_BASE_URL", async () => {
    vi.stubEnv("RESEND_BASE_URL", "http://127.0.0.1:9");
    fetchMock.mockResolvedValue(json(200, { id: "re-1" }));
    await sendEmail(EMAIL);
    expect(request().url).toBe("http://127.0.0.1:9/emails");
  });

  it.each([
    [
      json(403, { name: "validation_error", message: "The domain is not verified." }),
      "Resend error: The domain is not verified.",
    ],
    [
      new Response("<html>", { status: 502 }),
      "Resend error: Internal server error. We are unable to process your request right now, please try again later.",
    ],
    [json(200, { message: "Something failed" }), "Resend error: Something failed"],
    [json(200, {}), "Resend returned no data"],
  ])("throws the reason of a failure, without the key (%#)", async (response, expected) => {
    fetchMock.mockResolvedValue(response);
    const message = await failure();
    expect(message).toBe(expected);
    expect(message).not.toContain(KEY);
  });

  it("throws when the provider cannot be reached", async () => {
    fetchMock.mockRejectedValue(new TypeError(`bad header Bearer ${KEY}`));
    expect(await failure()).toBe(
      "Resend error: Unable to fetch data. The request could not be resolved.",
    );
  });
});
