/**
 * 同一样东西接连问好几次（轮询撞上用户刚点的那一下）时，只认最后发出去的那次：慢的旧回应不能盖掉新的。
 * 每次发之前领一个号，回来时问一声还是不是最新的：
 *
 *   const mine = turn();
 *   const next = await load();
 *   if (mine()) show(next);
 */
export function latest(): () => () => boolean {
  let last = 0;
  return () => {
    const mine = ++last;
    return () => mine === last;
  };
}
