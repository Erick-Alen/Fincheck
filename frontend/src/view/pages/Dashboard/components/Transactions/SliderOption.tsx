import { cn } from '@/app/utils/cn';
import { useSwiper } from 'swiper/react';

type SliderOptionProps = {
  isActive: boolean;
  month: string;
  index: number
}

export const SliderOption = ({ isActive, month, index }: SliderOptionProps) => {
  const swiper = useSwiper();
  return (
    <button
      onClick={() => swiper.slideTo(index)}
      className={cn(
        'w-full h-12 rounded-full text-sm text-gray-800 dark:text-gray-300 tracking-[-0.5] font-medium',
        isActive && 'bg-white dark:bg-gray-800 dark:text-gray-100'
      )}
    >
      {month}
    </button>
  );
};
