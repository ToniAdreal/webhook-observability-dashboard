import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import App from "./App";

describe("Hookscope dashboard (incident fixture)", () => {
  it("renders the headline KPIs from the fixture", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Hookscope" })).toBeInTheDocument();
    expect(screen.getByText("78.0%")).toBeInTheDocument();
    expect(screen.getByText("39 of 50 attempts succeeded")).toBeInTheDocument();
    expect(screen.getByText("event pairs inside their retry budget")).toBeInTheDocument();
    expect(screen.getByText(/cross-check: consistent/)).toBeInTheDocument();
  });

  it("highlights the sustained-5xx billing endpoint as failing, worst first", () => {
    render(<App />);
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row");
    // Header + 3 endpoints, failing first.
    expect(rows).toHaveLength(4);
    expect(rows[1]).toHaveAttribute("data-health", "failing");
    expect(within(rows[1]).getByText("https://hooks.acme.example/billing")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Failing")).toBeInTheDocument();
    expect(within(rows[1]).getByText("25.0%")).toBeInTheDocument();
    expect(rows[2]).toHaveAttribute("data-health", "degraded");
    expect(rows[3]).toHaveAttribute("data-health", "healthy");
    expect(within(rows[3]).getByText("100.0%")).toBeInTheDocument();
  });

  it("renders the hourly sparkline with the 10:00 dip labelled", () => {
    render(<App />);
    const chart = screen.getByRole("img", { name: /Success rate over time/ });
    expect(chart).toHaveAccessibleName(/lowest 60\.0% at 10:00 UTC/);
    expect(screen.getByText("60.0%")).toBeInTheDocument();
  });

  it("lists the most recent failures newest first", () => {
    render(<App />);
    const list = screen.getByRole("list", { name: "Most recent failures" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent("evt-bill-1045");
    expect(items[0]).toHaveTextContent("HTTP 500");
  });

  it("renders the SLO burn-rate panel with the global alert firing", () => {
    const { container } = render(<App />);
    expect(screen.getByRole("heading", { name: "SLO burn-rate alerts" })).toBeInTheDocument();
    expect(screen.getByText(/pages only when both the 1h and 6h windows burn above 2×/)).toBeInTheDocument();
    const global = container.querySelector('[data-scope="global"]');
    expect(global).toHaveAttribute("data-status", "firing");
    expect(global).toHaveTextContent("Firing");
    expect(global).toHaveTextContent("1h burn 14.3× (1 failed / 7 attempts)");
    expect(global).toHaveTextContent("6h burn 22.0× (11 failed / 50 attempts)");
  });

  it("shows billing as insufficient-data and alerts held by the dual-window rule", () => {
    const { container } = render(<App />);
    const billing = container.querySelector('[data-scope="https://hooks.acme.example/billing"]');
    expect(billing).toHaveAttribute("data-status", "insufficient-data");
    expect(billing).toHaveTextContent("Insufficient data");
    expect(billing).toHaveTextContent("6h burn 75.0× (9 failed / 12 attempts)");
    const alerts = container.querySelector('[data-scope="https://hooks.acme.example/alerts"]');
    expect(alerts).toHaveAttribute("data-status", "ok");
    expect(alerts).toHaveTextContent("dual-window rule holds the page");
    const orders = container.querySelector('[data-scope="https://hooks.acme.example/orders"]');
    expect(orders).toHaveAttribute("data-status", "ok");
  });

  it("delivers the global firing notification to the outbox panel", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Alert notifications" })).toBeInTheDocument();
    expect(screen.getByText(/1 delivered to the in-memory outbox · 0 suppressed by the 30m cooldown · 0 silenced/)).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Delivered alert notifications" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute("data-kind", "firing");
    expect(items[0]).toHaveTextContent("[FIRING] All endpoints");
    expect(items[0]).toHaveTextContent("14.3×");
  });

  it("renders silences by lifecycle bucket without hiding alert state", () => {
    const { container } = render(<App />);
    expect(
      screen.getByRole("heading", { name: "Alert silences & maintenance windows" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 active · 1 expiring soon · 1 scheduled · 1 expired · 0 notifications silenced/),
    ).toBeInTheDocument();
    const billing = container.querySelector('[data-silence="billing-provider-maintenance"]');
    expect(billing).toHaveAttribute("data-status", "active");
    expect(billing).toHaveTextContent("billing provider maintenance");
    const tonight = container.querySelector('[data-silence="maint-tonight:all"]');
    expect(tonight).toHaveAttribute("data-status", "scheduled");
    expect(tonight).toHaveTextContent("maintenance window maint-tonight");
    const expired = container.querySelector('[data-silence="orders-morning-work"]');
    expect(expired).toHaveAttribute("data-status", "expired");
    // The silenced billing scope still shows its real alert verdict.
    const billingAlert = container.querySelector(
      '[data-scope="https://hooks.acme.example/billing"]',
    );
    expect(billingAlert).toHaveAttribute("data-status", "insufficient-data");
  });

  it("renders the global firing alert as one grouped incident", () => {
    const { container } = render(<App />);
    expect(
      screen.getByRole("heading", { name: "Alert incidents (fingerprint grouping)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 active incident · 0 repeats suppressed by storm grouping · 15m sliding window/),
    ).toBeInTheDocument();
    const rows = container.querySelectorAll("[data-incident]");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAttribute("data-status", "active");
    expect(rows[0]).toHaveTextContent("All endpoints");
    expect(rows[0]).toHaveTextContent("fingerprint");
    expect(rows[0]).toHaveTextContent("1 event · 0 suppressed · 1 notification");
  });

  it("switches to the empty snapshot and shows the no-traffic state", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Empty snapshot" }));
    expect(screen.getByRole("heading", { name: "No delivery attempts in this snapshot" })).toBeInTheDocument();
    expect(screen.queryByText("78.0%")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "SLO burn-rate alerts" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Incident fixture" }));
    expect(screen.getByText("78.0%")).toBeInTheDocument();
  });
});
