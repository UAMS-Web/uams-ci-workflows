rm -f /tmp/ini-probe.log
vendor/bin/pest --mutate --everything --covered-only "$@"
status=$?
echo "== what the processes of this mutation run saw (count, line)"
sort /tmp/ini-probe.log | uniq -c
exit $status
