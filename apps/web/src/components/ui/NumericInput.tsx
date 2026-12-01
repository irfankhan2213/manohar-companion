import React, { useState, useEffect, useRef } from 'react';

export interface NumericInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> {
  value: number;
  onValueChange: (val: number) => void;
  min?: number;
  max?: number;
  allowDecimal?: boolean;
  emptyValue?: number;
  selectOnFocus?: boolean;
}

/**
 * Controlled numeric input that lets users clear default digits (e.g. `1` or `0`)
 * via Backspace without snapping back mid-edit, committing the fallback on blur.
 */
export const NumericInput: React.FC<NumericInputProps> = ({
  value,
  onValueChange,
  min,
  max,
  allowDecimal = true,
  emptyValue,
  selectOnFocus = true,
  step,
  onFocus,
  onBlur,
  ...rest
}) => {
  const isFocusedRef = useRef(false);
  const lastCommittedRef = useRef<number>(value);
  const [rawText, setRawText] = useState<string>(() =>
    typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
  );

  useEffect(() => {
    if (!isFocusedRef.current && value !== lastCommittedRef.current) {
      lastCommittedRef.current = value;
      setRawText(typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
    }
  }, [value]);

  const clampValue = (num: number): number => {
    let clamped = num;
    if (min !== undefined && clamped < min) clamped = min;
    if (max !== undefined && clamped > max) clamped = max;
    return clamped;
  };

  const commit = (val: number) => {
    lastCommittedRef.current = val;
    onValueChange(val);
  };

  const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    isFocusedRef.current = true;
    if (selectOnFocus) {
      try {
        e.currentTarget.select();
      } catch {}
    }
    onFocus?.(e);
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    setRawText(next);

    if (next === '' || next === '-' || next === '.' || next === '-.') {
      commit(0);
      return;
    }

    const parsed = allowDecimal ? parseFloat(next) : parseInt(next, 10);
    if (!Number.isNaN(parsed) && Number.isFinite(parsed)) {
      commit(clampValue(parsed));
    }
  };

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    isFocusedRef.current = false;
    const trimmed = rawText.trim();
    const fallback = emptyValue !== undefined ? emptyValue : min !== undefined ? min : 0;

    if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') {
      const finalVal = clampValue(fallback);
      setRawText(String(finalVal));
      commit(finalVal);
    } else {
      const parsed = allowDecimal ? parseFloat(trimmed) : parseInt(trimmed, 10);
      const finalVal =
        !Number.isNaN(parsed) && Number.isFinite(parsed)
          ? clampValue(parsed)
          : clampValue(fallback);
      setRawText(String(finalVal));
      commit(finalVal);
    }
    onBlur?.(e);
  };

  return (
    <input
      {...rest}
      type="number"
      inputMode={allowDecimal ? 'decimal' : 'numeric'}
      min={min}
      max={max}
      step={step ?? (allowDecimal ? 'any' : '1')}
      value={rawText}
      onFocus={handleFocus}
      onChange={handleChange}
      onBlur={handleBlur}
    />
  );
};
