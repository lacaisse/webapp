// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  HTTP_URL_INVALID,
  httpUrlSchema,
  httpUrlOrNull,
  isHttpUrl,
  parseNavigationTarget,
  optionalHttpUrlSchema,
  parseHttpUrl,
} from "./http-url";

describe("parseHttpUrl", () => {
  it("accepts absolute http and https URLs and normalises them", () => {
    expect(parseHttpUrl("https://example.org")).toBe("https://example.org/");
    expect(parseHttpUrl("http://example.org/a?b=1#c")).toBe(
      "http://example.org/a?b=1#c",
    );
    expect(parseHttpUrl("HTTPS://Example.ORG/Path")).toBe(
      "https://example.org/Path",
    );
    expect(parseHttpUrl("https://example.org:8443/x")).toBe(
      "https://example.org:8443/x",
    );
  });

  it("ignores surrounding whitespace", () => {
    expect(parseHttpUrl("  https://example.org/x  ")).toBe(
      "https://example.org/x",
    );
    expect(parseHttpUrl("\thttps://example.org/\n")).toBe(
      "https://example.org/",
    );
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "\tjavascript:alert(1)",
    "\njavascript:alert(1)",
    "\u0000javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "javascript://x/%0aalert(1)",
    "javascript://example.org/%0aalert(1)",
    "data:text/html,<b>x</b>",
    "DATA:text/html;base64,PGI+eDwvYj4=",
    "vbscript:msgbox(1)",
    "blob:https://example.org/0b6e3f0c",
    "file:///etc/hosts",
    "ftp://example.org/",
    "mailto:someone@example.org",
  ])("refuses other schemes: %j", (value) => {
    expect(parseHttpUrl(value)).toBeNull();
  });

  it.each([
    "//example.org/x",
    "/relative/path",
    "example.org",
    "https:example.org",
    "https:/example.org",
    "http://",
    "https://",
  ])("refuses relative and incomplete URLs: %j", (value) => {
    expect(parseHttpUrl(value)).toBeNull();
  });

  it.each([
    "https://user:pass@example.org/",
    "https://user@example.org/",
    "http://:pass@example.org/",
  ])("refuses embedded credentials: %j", (value) => {
    expect(parseHttpUrl(value)).toBeNull();
  });

  it.each([
    "https://example.org/a\tb",
    "https://example.org/a\nb",
    "https://exa\rmple.org/",
    "https://example.org/\u0000",
    "https://example.org/\u007f",
    "https://example.org/\u0085",
  ])("refuses control characters inside the URL: %j", (value) => {
    expect(parseHttpUrl(value)).toBeNull();
  });

  it.each(["", "   ", "\t\n", null, undefined, 42, {}, ["https://a.b"]])(
    "returns null for empty and non-string values: %j",
    (value) => {
      expect(parseHttpUrl(value)).toBeNull();
      expect(isHttpUrl(value)).toBe(false);
    },
  );
});

describe("parseNavigationTarget", () => {
  it("keeps in-app paths", () => {
    expect(parseNavigationTarget("/join/thanks?id=1")).toBe("/join/thanks?id=1");
  });

  it("normalises absolute http(s) URLs", () => {
    expect(parseNavigationTarget("https://example.org")).toBe("https://example.org/");
  });

  it.each([
    "//example.org/x",
    "/\\example.org/x",
    "/x\nalert(1)",
    "javascript:alert(1)",
    "data:text/html,x",
    "",
    null,
  ])("refuses %j", (value) => {
    expect(parseNavigationTarget(value)).toBeNull();
  });
});

describe("httpUrlOrNull", () => {
  it("keeps a valid value as given, trimmed", () => {
    expect(httpUrlOrNull(" https://Example.org ")).toBe("https://Example.org");
  });

  it("drops anything else", () => {
    expect(httpUrlOrNull("javascript:alert(1)")).toBeNull();
    expect(httpUrlOrNull("ipfs://bafy")).toBeNull();
    expect(httpUrlOrNull(null)).toBeNull();
  });
});

describe("httpUrlSchema", () => {
  it("keeps the trimmed value of a valid URL", () => {
    expect(httpUrlSchema().parse(" https://example.org/x ")).toBe(
      "https://example.org/x",
    );
  });

  it("reports the settings error key", () => {
    const result = httpUrlSchema().safeParse("javascript:alert(1)");
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(HTTP_URL_INVALID);
  });

  it("reports a caller's own error key", () => {
    const result = httpUrlSchema("custom.key").safeParse("data:text/html,x");
    expect(result.error?.issues[0].message).toBe("custom.key");
  });
});

describe("optionalHttpUrlSchema", () => {
  const schema = z.object({ link: optionalHttpUrlSchema() });

  it("accepts an http(s) URL, empty, null and absent", () => {
    expect(schema.parse({ link: "https://example.org" }).link).toBe(
      "https://example.org",
    );
    expect(schema.parse({ link: "" }).link).toBe("");
    expect(schema.parse({ link: null }).link).toBeNull();
    expect(schema.parse({}).link).toBeUndefined();
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "//example.org",
    "https://user:pass@example.org",
  ])("refuses %j with the settings error key", (value) => {
    const result = schema.safeParse({ link: value });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(HTTP_URL_INVALID);
  });
});
