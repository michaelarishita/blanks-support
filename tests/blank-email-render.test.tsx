// @vitest-environment jsdom
import { describe, expect, it, vi, beforeAll } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { collapseDisplayWhitespace } from "@/lib/email/parse";
import type { Message } from "@/lib/types";

// Thread imports a "use server" module, which cannot be evaluated outside the
// Next request pipeline.
vi.mock("@/app/actions", () => ({ retryDelivery: vi.fn() }));
const Thread = (await import("@/components/Thread")).default;

beforeAll(() => {
  // jsdom has no layout, so the auto-scroll effect needs a stub.
  Element.prototype.scrollIntoView = vi.fn();
});

/**
 * Ticket #1757: an Amazon Seller notification whose text/plain part is a
 * flattened HTML table — a lone header, dozens of whitespace-only lines, the
 * real message, more whitespace, then the footer. Rendered with
 * `whitespace-pre-wrap` the blank runs became 5187px of nothing at 390px and
 * the body read as an empty white box on a phone.
 *
 * The blank "lines" are tabs and spaces, which is why they survived: a genuine
 * text/plain part never passes through htmlPartToText, so nothing collapsed
 * them before this fix.
 */
const amazonShape = [
  "96",
  "\t",
  "   \t   ",
  "\t\t\t",
  "        ",
  "Brand Qualification Application for Blank's - US",
  "   ",
  "\t",
  "        ",
  "   \t",
  "          ",
  "Thanks for giving us the chance to help you with your request.",
  "\t   ",
  "        ",
  "   ",
  "\t\t",
  "Copyright  2026 Amazon, Inc, or its affiliates. All rights reserved.",
  "   ",
  "\t",
  "SPC-USAmazon-1811997427020009",
].join("\n");

describe("collapseDisplayWhitespace", () => {
  it("removes the whitespace-only line runs that make a body look blank", () => {
    const out = collapseDisplayWhitespace(amazonShape);
    // No run of three or more newlines survives — at most one empty separator.
    expect(/\n{3,}/.test(out)).toBe(false);
    // No line is left with only trailing whitespace.
    expect(/[^\S\n]+$/m.test(out)).toBe(false);
    // And it is dramatically shorter than the whitespace-laden original.
    expect(out.length).toBeLessThan(amazonShape.length);
  });

  it("keeps every line of real content, in order", () => {
    const out = collapseDisplayWhitespace(amazonShape);
    expect(out).toContain("Brand Qualification Application");
    expect(out).toContain("Thanks for giving us the chance");
    expect(out).toContain("Copyright  2026 Amazon");
    expect(out).toContain("SPC-USAmazon-1811997427020009");
  });

  it("leaves ordinary text with single blank-line paragraphs untouched", () => {
    const normal = "Hi there,\n\nMy order hasn't arrived.\n\nThanks";
    expect(collapseDisplayWhitespace(normal)).toBe(normal);
  });
});

const baseInbound: Message = {
  id: "m1",
  ticket_id: "t1",
  direction: "inbound",
  type: "public",
  agent_id: null,
  body_text: amazonShape,
  body_html: null,
  delivery_status: "stored",
  created_at: "2026-10-28T19:05:59.000Z",
  agent: null,
};

describe("an email body never renders as a blank box", () => {
  it("shows the real content instead of a wall of whitespace", () => {
    cleanup();
    const { container } = render(
      <Thread messages={[baseInbound]} customerName="Amazon" />
    );
    const body = container.querySelector(".whitespace-pre-wrap");
    expect(body).toBeTruthy();
    expect(body!.textContent).toContain("Thanks for giving us the chance");
    // The rendered text must not carry the giant blank runs that caused the
    // 5187px white box — that is the bug, in the one form a DOM test can see.
    expect(/\n{3,}/.test(body!.textContent ?? "")).toBe(false);
  });

  it("states there is no readable text rather than showing emptiness", () => {
    cleanup();
    const whitespaceOnly: Message = {
      ...baseInbound,
      id: "m2",
      body_text: "\n\t   \n\n        \n\t\t\n   ",
    };
    const { container } = render(
      <Thread messages={[whitespaceOnly]} customerName="Amazon" />
    );
    expect(container.textContent).toContain("No readable text in this message");
    // No empty pre-wrap div masquerading as a message.
    const body = container.querySelector(".whitespace-pre-wrap");
    expect(body).toBeFalsy();
  });
});
