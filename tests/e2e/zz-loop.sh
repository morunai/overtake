end=$(($(date +%s) + 1500))
i=0
while [ $(date +%s) -lt $end ]; do
  i=$((i+1))
  echo "PASS $i"
  node --test tests/e2e/zz-ci-repro.test.ts 2>&1 | grep -E "^(BAD|GOOD|   -?[0-9]|✖|.*Error)" | cut -c1-900
done
echo "LOOPED $i"
