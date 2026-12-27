import { expect, test } from "bun:test";
import { Schema } from "effect";

import {
  DeleteGrabRequest,
  PageAnnotation,
  pageUrlKey,
  UpdateGrabNoteRequest,
} from "./grab.models.ts";

test("pageUrlKey keeps origin, pathname, and search while stripping hash", () => {
  expect(pageUrlKey("http://localhost:6006/?path=/story/button--primary#docs")).toBe(
    "http://localhost:6006/?path=/story/button--primary",
  );
  expect(pageUrlKey("http://localhost:6006/?path=/story/button--secondary")).toBe(
    "http://localhost:6006/?path=/story/button--secondary",
  );
  expect(pageUrlKey("https://example.com/a/b#top")).toBe("https://example.com/a/b");
  expect(pageUrlKey("https://example.com/a/c")).toBe("https://example.com/a/c");
  expect(pageUrlKey("file:///Users/test/index.html?v=1#section")).toBe(
    "file:///Users/test/index.html?v=1",
  );
  expect(pageUrlKey("not a valid url")).toBe("not a valid url");
});

test("PageAnnotation, UpdateGrabNoteRequest, and DeleteGrabRequest enforce bounds", () => {
  const annotation = {
    id: "grab-1",
    note: "Align icon",
    locator: [{ root: "document" as const, xpath: "/html[1]/body[1]/button[1]" }],
  };
  expect(Schema.decodeUnknownSync(PageAnnotation)(annotation)).toEqual(annotation);
  expect(() =>
    Schema.decodeUnknownSync(PageAnnotation)({ ...annotation, note: "x".repeat(2001) }),
  ).toThrow();

  expect(Schema.decodeUnknownSync(UpdateGrabNoteRequest)({ id: "grab-1", note: "Updated" })).toEqual({
    id: "grab-1",
    note: "Updated",
  });
  expect(() =>
    Schema.decodeUnknownSync(UpdateGrabNoteRequest)({ id: "grab-1", note: "x".repeat(2001) }),
  ).toThrow();

  expect(Schema.decodeUnknownSync(DeleteGrabRequest)({ id: "grab-1" })).toEqual({ id: "grab-1" });
});
