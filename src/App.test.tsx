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
    const list = screen.getByRole("list");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent("evt-bill-1045");
    expect(items[0]).toHaveTextContent("HTTP 500");
  });

  it("switches to the empty snapshot and shows the no-traffic state", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Empty snapshot" }));
    expect(screen.getByRole("heading", { name: "No delivery attempts in this snapshot" })).toBeInTheDocument();
    expect(screen.queryByText("78.0%")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Incident fixture" }));
    expect(screen.getByText("78.0%")).toBeInTheDocument();
  });
});
