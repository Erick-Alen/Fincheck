import { useMemo, useState } from 'react';
import { MONTHS } from '@/app/config/constants';
import { MonthlyCashflowPoint } from '@/app/entities/Analytics';
import { cn } from '@/app/utils/cn';
import { formatCurrency } from '@/app/utils/formatCurrency';

interface CashflowChartProps {
  data: MonthlyCashflowPoint[];
  valuesVisible: boolean;
}

const CHART_WIDTH = 760;
const CHART_HEIGHT = 240;
const PAD_LEFT = 56;
const PAD_RIGHT = 16;
const PAD_TOP = 16;
const PAD_BOTTOM = 34;

function formatCompact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function CashflowChart({ data, valuesVisible }: CashflowChartProps) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const metrics = useMemo(() => {
    const maxMagnitude = Math.max(
      100,
      ...data.flatMap(point => [point.income, point.outcome, Math.abs(point.net)]),
    );
    const niceMax = Math.ceil(maxMagnitude / 500) * 500;
    const plotWidth = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
    const plotHeight = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
    const stepX = data.length > 0 ? plotWidth / data.length : plotWidth;
    const barWidth = Math.max(6, Math.min(18, stepX * 0.28));

    const yForValue = (val: number) => {
      const clamped = Math.max(0, Math.min(niceMax, val));
      return PAD_TOP + plotHeight - (clamped / niceMax) * plotHeight;
    };

    const ticks = [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
      value: niceMax * ratio,
      y: PAD_TOP + plotHeight - ratio * plotHeight,
    }));

    const points = data.map((point, index) => {
      const centerX = PAD_LEFT + stepX * index + stepX / 2;
      const incomeY = yForValue(point.income);
      const outcomeY = yForValue(point.outcome);
      const netY = yForValue(Math.max(0, point.net));
      return {
        point,
        index,
        centerX,
        incomeX: centerX - barWidth - 2,
        outcomeX: centerX + 2,
        incomeY,
        incomeHeight: Math.max(0, PAD_TOP + plotHeight - incomeY),
        outcomeY,
        outcomeHeight: Math.max(0, PAD_TOP + plotHeight - outcomeY),
        netY,
        shortLabel: `${MONTHS[point.month] ?? point.label}`,
      };
    });

    const netLinePath = points
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.centerX.toFixed(1)} ${p.netY.toFixed(1)}`)
      .join(' ');

    return { niceMax, plotHeight, barWidth, stepX, ticks, points, netLinePath };
  }, [data]);

  const highlighted = activeIndex !== null ? data[activeIndex] : data[data.length - 1];

  return (
    <section
      aria-label='Monthly cashflow chart'
      className='bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl p-5 flex flex-col gap-4'
    >
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div>
          <h2 className='text-base font-bold tracking-[-0.5px] text-gray-900 dark:text-gray-100'>
            Income vs Expenses & Net Cashflow
          </h2>
          <p className='text-xs text-gray-500 dark:text-gray-400'>
            Monthly server-aggregated cashflow across the selected period
          </p>
        </div>

        <div className='flex items-center gap-4 text-xs font-medium text-gray-600 dark:text-gray-300'>
          <span className='flex items-center gap-1.5'>
            <span className='w-2.5 h-2.5 rounded-sm bg-teal-600 dark:bg-teal-400 inline-block' />
            Income
          </span>
          <span className='flex items-center gap-1.5'>
            <span className='w-2.5 h-2.5 rounded-sm bg-rose-500 dark:bg-rose-400 inline-block' />
            Expenses
          </span>
          <span className='flex items-center gap-1.5'>
            <span className='w-2.5 h-0.5 bg-indigo-600 dark:bg-indigo-400 inline-block' />
            Net
          </span>
        </div>
      </div>

      {highlighted && (
        <div
          data-testid='cashflow-highlight'
          className='flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-gray-800/70 text-xs'
        >
          <span className='font-semibold text-gray-800 dark:text-gray-100'>
            {MONTHS[highlighted.month]} {highlighted.year}
          </span>
          <div className='flex flex-wrap items-center gap-4'>
            <span className='text-teal-700 dark:text-teal-300'>
              Income:{' '}
              <strong className={cn(!valuesVisible && 'blur-sm select-none')}>
                {formatCurrency(highlighted.income)}
              </strong>
            </span>
            <span className='text-rose-700 dark:text-rose-300'>
              Expenses:{' '}
              <strong className={cn(!valuesVisible && 'blur-sm select-none')}>
                {formatCurrency(highlighted.outcome)}
              </strong>
            </span>
            <span
              className={cn(
                highlighted.net >= 0
                  ? 'text-indigo-700 dark:text-indigo-300'
                  : 'text-rose-700 dark:text-rose-300',
              )}
            >
              Net:{' '}
              <strong className={cn(!valuesVisible && 'blur-sm select-none')}>
                {formatCurrency(highlighted.net)}
              </strong>
            </span>
            <span className='text-gray-600 dark:text-gray-300'>
              Savings: <strong>{highlighted.savingsRate.toFixed(1)}%</strong>
            </span>
          </div>
        </div>
      )}

      <div className='w-full overflow-x-auto'>
        <svg
          role='img'
          aria-label='Income versus expenses bar chart with net cashflow trend'
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          className='w-full min-w-[540px] h-60'
        >
          {metrics.ticks.map(tick => (
            <g key={tick.value}>
              <line
                x1={PAD_LEFT}
                x2={CHART_WIDTH - PAD_RIGHT}
                y1={tick.y}
                y2={tick.y}
                className='stroke-gray-200 dark:stroke-gray-800'
                strokeDasharray='3 3'
              />
              <text
                x={PAD_LEFT - 8}
                y={tick.y + 4}
                textAnchor='end'
                className='fill-gray-500 dark:fill-gray-400 text-[10px]'
              >
                {valuesVisible ? formatCompact(tick.value) : '•••'}
              </text>
            </g>
          ))}

          {metrics.points.map(item => {
            const isSelected = activeIndex === item.index;
            return (
              <g
                key={item.point.label}
                tabIndex={0}
                role='button'
                aria-label={`${MONTHS[item.point.month]} ${item.point.year}: Income ${formatCurrency(item.point.income)}, Expenses ${formatCurrency(item.point.outcome)}`}
                onMouseEnter={() => setActiveIndex(item.index)}
                onFocus={() => setActiveIndex(item.index)}
                onMouseLeave={() => setActiveIndex(null)}
                className='cursor-pointer outline-none'
              >
                <rect
                  x={item.centerX - metrics.stepX / 2}
                  y={PAD_TOP}
                  width={metrics.stepX}
                  height={metrics.plotHeight}
                  className={cn(
                    'transition-colors',
                    isSelected ? 'fill-gray-200/40 dark:fill-gray-700/30' : 'fill-transparent',
                  )}
                />
                <rect
                  x={item.incomeX}
                  y={item.incomeY}
                  width={metrics.barWidth}
                  height={item.incomeHeight}
                  rx={3}
                  className='fill-teal-600 dark:fill-teal-400'
                />
                <rect
                  x={item.outcomeX}
                  y={item.outcomeY}
                  width={metrics.barWidth}
                  height={item.outcomeHeight}
                  rx={3}
                  className='fill-rose-500 dark:fill-rose-400'
                />
                <text
                  x={item.centerX}
                  y={CHART_HEIGHT - 12}
                  textAnchor='middle'
                  className={cn(
                    'text-[10px] font-medium',
                    isSelected
                      ? 'fill-gray-900 dark:fill-gray-100 font-bold'
                      : 'fill-gray-500 dark:fill-gray-400',
                  )}
                >
                  {item.shortLabel}
                </text>
              </g>
            );
          })}

          {metrics.points.length > 1 && (
            <path
              d={metrics.netLinePath}
              fill='none'
              strokeWidth={2}
              className='stroke-indigo-600 dark:stroke-indigo-400 pointer-events-none'
            />
          )}

          {metrics.points.map(item => (
            <circle
              key={`net-${item.point.label}`}
              cx={item.centerX}
              cy={item.netY}
              r={activeIndex === item.index ? 4.5 : 3}
              className='fill-indigo-600 dark:fill-indigo-400 stroke-white dark:stroke-gray-900 pointer-events-none'
              strokeWidth={1.5}
            />
          ))}
        </svg>
      </div>
    </section>
  );
}
