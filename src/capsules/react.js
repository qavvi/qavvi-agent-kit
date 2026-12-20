"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { reviewMainnetPayment } from "./payment-guard.js";

// A review starts only in response to an explicit action. In particular,
// mounting, rendering with changed props or React Strict Mode never starts one.
export function usePaymentReview() {
  const [state, setState] = useState({ status: "idle" });
  const mounted = useRef(true);
  const current = useRef(null);
  const invalidate = useCallback(() => {
    clearTimeout(current.current?.timer);
    current.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      invalidate();
    };
  }, [invalidate]);

  const reset = useCallback(() => {
    invalidate();
    if (mounted.current) setState({ status: "idle" });
  }, [invalidate]);

  const review = useCallback(
    async (options) => {
      if (!mounted.current) return;
      invalidate();
      const request = {};
      current.current = request;
      setState({ status: "reviewing" });
      try {
        const result = await reviewMainnetPayment(options);
        if (current.current !== request) return;
        const expire = () => {
          if (current.current !== request) return;
          invalidate();
          setState({ status: "expired" });
        };
        const remaining = result.expiresAt - Date.now();
        if (remaining <= 0) return expire();
        request.timer = setTimeout(expire, remaining);
        const guard = Object.freeze({
          ...result,
          async sign(signOptions) {
            // Also reject a captured handle after replacement or unmount, even
            // when a throttled background tab hasn't run the expiry timer yet.
            if (current.current !== request || Date.now() >= result.expiresAt) {
              expire();
              throw Error("Request a fresh payment review before signing.");
            }
            invalidate();
            setState({ status: "used" });
            return result.sign(signOptions);
          },
        });
        setState({ status: "ready", guard });
      } catch {
        if (current.current !== request) return;
        invalidate();
        // No private terms, server messages or raw exceptions in the UI.
        setState({ status: "error" });
      }
    },
    [invalidate],
  );

  return { ...state, review, reset };
}
